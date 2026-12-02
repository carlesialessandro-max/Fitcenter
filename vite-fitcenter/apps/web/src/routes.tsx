import { createBrowserRouter, Navigate } from "react-router-dom"
import { AuthGuard, LoginRedirect } from "@/components/AuthGuard"
import { AppLayout } from "@/layouts/AppLayout"
import { useAuth } from "@/contexts/AuthContext"
import { Login } from "@/pages/Login"
import { Dashboard } from "@/pages/Dashboard"
import { LeadList } from "@/features/crm/LeadList"
import { LeadDetail } from "@/features/crm/LeadDetail"
import { NewLead } from "@/features/crm/NewLead"
import { Abbonamenti } from "@/pages/Abbonamenti"
import { ControlloAttivazionePhon } from "@/pages/ControlloAttivazionePhon"
import { AbbonamentoDettaglio } from "@/pages/AbbonamentoDettaglio"
import { AndamentoAbbonamenti } from "@/pages/AndamentoAbbonamenti"
import { AndamentoVenditeBambini } from "@/pages/AndamentoVenditeBambini"
import { VenditeCross } from "@/pages/VenditeCross"
import { Telefonate } from "@/pages/Telefonate"
import { WhatsappLog } from "@/pages/WhatsappLog"
import { ConvalideConsulenti } from "@/pages/ConvalideConsulenti"
import { AttiviAnalisi } from "@/pages/AttiviAnalisi"
import { ScadutiEx } from "@/pages/ScadutiEx"
import { SignaturesAdmin } from "@/pages/SignaturesAdmin"
import { FirmaDaCassa } from "@/pages/FirmaDaCassa"
import { Scontrini } from "@/pages/Scontrini"
import { SignPublicPage } from "@/pages/SignPublic"
import { Corsi, CorsiNoShow } from "@/pages/Corsi"
import { CorsiPresenze } from "@/pages/CorsiPresenze"
import { NuotoLiberoPresenze } from "@/pages/NuotoLiberoPresenze"
import { InformativaPrivacy } from "@/pages/InformativaPrivacy"
import { StampaReport } from "@/pages/StampaReport"
import { Campus } from "@/pages/Campus"
import { ScuolaNuoto } from "@/pages/ScuolaNuoto"
import { ScuolaNuotoNoteArchivio } from "@/pages/ScuolaNuotoNoteArchivio"
import { ScuolaNuotoRinnovi } from "@/pages/ScuolaNuotoRinnovi"
import { LezioniPrivate } from "@/pages/LezioniPrivate"
import { PiscinaMappa } from "@/pages/PiscinaMappa"
import { Incassi } from "@/pages/Incassi"
import { Danza } from "@/pages/Danza"
import { Referral } from "@/pages/Referral"
import { AdminCalendario } from "@/pages/AdminCalendario"
import { CalendarioHub } from "@/pages/CalendarioHub"
import { CalendarioIstruttoriPage } from "@/pages/CalendarioIstruttoriPage"
import { CalendarioRepartoPage } from "@/pages/CalendarioReparto"
import { Utenti } from "@/pages/Utenti"
import { LibroPaga } from "@/pages/LibroPaga"
import { LibroPagaAccesso } from "@/pages/LibroPagaAccesso"
import { AdminMenu } from "@/pages/AdminMenu"
import { AmministrazioneCosti } from "@/pages/AmministrazioneCosti"
import { MieFeriePage } from "@/pages/DipendentiFerie"
import { Disiscrizione } from "@/pages/Disiscrizione"
import { OffertaLanding } from "@/pages/OffertaLanding"

function DashboardOrRedirect() {
  const { leadFilter, role, user } = useAuth()
  if (role === "admin") return <AdminMenu />
  if (user?.pages?.length) {
    if (user.pages.includes("/")) return <Dashboard />
    return <Navigate to={user.pages[0] ?? "/"} replace />
  }
  if (leadFilter === "bambini" || role === "crm") return <Navigate to="/crm" replace />
  if (role === "corsi" || role === "istruttore") return <Navigate to="/corsi" replace />
  if (role === "campus") return <Navigate to="/campus" replace />
  if (role === "firme") return <Navigate to="/firma-cassa" replace />
  if (role === "scuola_nuoto") return <Navigate to="/scuola-nuoto" replace />
  if (role === "bagnini") return <Navigate to="/piscina" replace />
  if (role === "danza") return <Navigate to="/danza" replace />
  if (role === "calendari") return <Navigate to="/calendario" replace />
  return <Dashboard />
}

function ClientiDisabilitata() {
  return (
    <div className="flex min-h-[40vh] items-center justify-center p-6">
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-8 text-center">
        <h2 className="text-lg font-semibold text-zinc-200">Clienti</h2>
        <p className="mt-2 text-sm text-zinc-500">Pagina temporaneamente non disponibile.</p>
      </div>
    </div>
  )
}

export const router = createBrowserRouter([
  {
    path: "/firma/:token",
    element: <SignPublicPage />,
  },
  {
    path: "/informativa",
    element: <InformativaPrivacy />,
  },
  {
    path: "/disiscrizione",
    element: <Disiscrizione />,
  },
  {
    path: "/l/:id",
    element: <OffertaLanding />,
  },
  {
    path: "/lpaga",
    element: <LibroPagaAccesso />,
  },
  {
    path: "/login",
    element: (
      <LoginRedirect>
        <Login />
      </LoginRedirect>
    ),
  },
  {
    path: "/",
    element: (
      <AuthGuard>
        <AppLayout />
      </AuthGuard>
    ),
    children: [
      { index: true, element: <DashboardOrRedirect /> },
      { path: "dashboard", element: <Dashboard /> },
      { path: "corsi", element: <Corsi /> },
      { path: "corsi/presenze", element: <CorsiPresenze /> },
      { path: "corsi/nuoto-libero", element: <NuotoLiberoPresenze /> },
      { path: "corsi/assenze", element: <CorsiNoShow /> },
      { path: "corsi/no-show", element: <Navigate to="/corsi/assenze" replace /> },
      { path: "campus", element: <Campus /> },
      { path: "danza", element: <Danza /> },
      { path: "referral", element: <Referral /> },
      { path: "scuola-nuoto", element: <ScuolaNuoto /> },
      { path: "scuola-nuoto/note", element: <ScuolaNuotoNoteArchivio /> },
      { path: "scuola-nuoto/rinnovi", element: <ScuolaNuotoRinnovi /> },
      { path: "lezioni-private", element: <Navigate to="/lezioni-private/richieste" replace /> },
      { path: "lezioni-private/richieste", element: <LezioniPrivate /> },
      { path: "lezioni-private/calendario", element: <LezioniPrivate /> },
      { path: "lezioni-private/istruttori", element: <LezioniPrivate /> },
      { path: "lezioni-private/abbonamenti", element: <LezioniPrivate /> },
      { path: "scuola-nuoto/lezioni-private", element: <Navigate to="/lezioni-private/richieste" replace /> },
      { path: "piscina", element: <PiscinaMappa /> },
      { path: "incassi", element: <Incassi /> },
      { path: "crm", element: <LeadList /> },
      { path: "crm/nuovo", element: <NewLead /> },
      { path: "crm/lead/:id", element: <LeadDetail /> },
      { path: "crm/whatsapp-log", element: <WhatsappLog /> },
      { path: "whatsapp-log", element: <Navigate to="/crm/whatsapp-log" replace /> },
      { path: "abbonamenti", element: <Abbonamenti /> },
      { path: "controllo-attivazione-phon", element: <ControlloAttivazionePhon /> },
      { path: "andamento-vendite", element: <AndamentoAbbonamenti /> },
      { path: "andamento-vendite-bambini", element: <AndamentoVenditeBambini /> },
      { path: "vendite-cross", element: <VenditeCross /> },
      { path: "telefonate", element: <Telefonate /> },
      { path: "convalide-consulenti", element: <ConvalideConsulenti /> },
      { path: "utenti", element: <Utenti /> },
      { path: "libro-paga", element: <LibroPaga /> },
      { path: "ferie", element: <MieFeriePage /> },
      { path: "amministrazione", element: <AmministrazioneCosti /> },
      { path: "amministrazione/spese", element: <AmministrazioneCosti /> },
      { path: "amministrazione/stipendi", element: <AmministrazioneCosti /> },
      { path: "amministrazione/dipendenti", element: <AmministrazioneCosti /> },
      { path: "amministrazione/reparti", element: <AmministrazioneCosti /> },
      { path: "amministrazione/report-collaboratori", element: <Navigate to="/libro-paga?tab=collaboratori" replace /> },
      { path: "abbonamenti/dettaglio/:id", element: <AbbonamentoDettaglio /> },
      { path: "attivi-analisi", element: <AttiviAnalisi /> },
      { path: "scaduti", element: <ScadutiEx /> },
      { path: "ex", element: <Navigate to="/scaduti" replace /> },
      { path: "firme", element: <SignaturesAdmin /> },
      { path: "firma-cassa", element: <FirmaDaCassa /> },
      { path: "scontrini", element: <Scontrini /> },
      { path: "stampa-report", element: <StampaReport /> },
      { path: "admin", element: <AdminCalendario /> },
      { path: "calendario", element: <CalendarioHub /> },
      { path: "calendario/personale", element: <CalendarioIstruttoriPage /> },
      { path: "calendario/istruttori", element: <Navigate to="/calendario/personale" replace /> },
      { path: "calendario/:segmento", element: <CalendarioRepartoPage /> },
      { path: "clienti", element: <ClientiDisabilitata /> },
      { path: "*", element: <Navigate to="/" replace /> },
    ],
  },
])
