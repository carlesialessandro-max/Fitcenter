import { Router } from "express"
import { getRicevuteUtenti, postInviaScontrino } from "../handlers/scontrini.js"
import { getDashboard, getDettaglioMese, getDettaglioAnno, getVenditeStorico, getVenditeMovimentiCategoriaDurata, getVenditeCross, getTotaliAnni, getClienti, getAbbonamenti, getControlloAttivazionePhon, getAbbonamentiAttiviAnalisi, getAbbonamentiAttiviContatti, getAbbonamentiScadutiCatalogo, getAbbonamentiScadutiContatti, postAbbonamentiAttiviInvia, getAbbonamentiAttiviInvii, deleteAbbonamentiAttiviInvio, deleteAbbonamentiAttiviInvii, getBudget, setBudget, getBudgetIncentivi, getLeadsFromGestionale, assignLeadToMe, getSqlStatus, getDebugConsulenti, getAbbonamentiFollowUp, updateAbbonamentiFollowUp, getCrmAppuntamenti, getCrmAppuntamentiOperatore, getCrmAppuntamentiCliente, getConvalidazioni, getConvalidazioniAdminAll, setConvalidazione, getOreLavorate, postOraLavorata, deleteOraLavorata, getReportConsulenti, getCassaMovimentiUtenti, getDanzaAttiviOggi, getReferralPresentati } from "../handlers/data.js"
import { getMailBlacklist, postMailBlacklist, postMailBlacklistImport, deleteMailBlacklist } from "../handlers/mailBlacklist.js"
import { getCampus, importCampusPlanningExcel, patchCampusCliente, patchCampusWeekNote } from "../handlers/campus.js"
import {
  deleteCalendarioInstructor,
  getCalendarioComparto,
  getCalendarioPianoOperativo,
  listCalendarioInstructors,
  patchCalendarioSlot,
  postCalendarioDuplica,
  postCalendarioInstructor,
  postCalendarioSendTurni,
  putCalendarioInstructor,
} from "../handlers/calendario.js"
import { getCorsiGestione, patchCorsiGestione, getCorsiClientiSearch } from "../handlers/corsiGestione.js"
import { getNuotoLibero, patchNuotoLibero } from "../handlers/nuotoLibero.js"
import { requireAdmin, requireAdminOrCampus, requireAdminOrOperatore, requireAuth, requireAdminOrDanza, requireScuolaNuotoRinnovi } from "../middleware/auth.js"
import {
  getScuolaNuotoRinnovi,
  getScuolaNuotoRinnoviMeta,
  postScuolaNuotoRinnoviInvia,
} from "../handlers/scuola-nuoto-rinnovi.js"
import multer from "multer"
import { getIncassi, getIncassiRiepilogo } from "../handlers/incassi.js"

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } })

export const dataRouter = Router()

dataRouter.use(requireAuth)

dataRouter.get("/calendario/instructors", listCalendarioInstructors)
dataRouter.post("/calendario/instructors", postCalendarioInstructor)
dataRouter.put("/calendario/instructors/:id", putCalendarioInstructor)
dataRouter.delete("/calendario/instructors/:id", deleteCalendarioInstructor)
dataRouter.post("/calendario/:comparto/send-turni", postCalendarioSendTurni)
dataRouter.get("/calendario/piano-operativo", getCalendarioPianoOperativo)
dataRouter.get("/calendario/:comparto", getCalendarioComparto)
dataRouter.patch("/calendario/:comparto/slot", patchCalendarioSlot)
dataRouter.post("/calendario/:comparto/duplica", postCalendarioDuplica)
// Route alternative per Express che decodifica underscore come spazio
dataRouter.get("/calendario/sala fitness", (req, res) => {
  ;(req.params as { comparto: string }).comparto = "sala_fitness"
  getCalendarioComparto(req, res)
})
dataRouter.patch("/calendario/sala fitness/slot", (req, res) => {
  ;(req.params as { comparto: string }).comparto = "sala_fitness"
  patchCalendarioSlot(req, res)
})
dataRouter.post("/calendario/sala fitness/duplica", (req, res) => {
  ;(req.params as { comparto: string }).comparto = "sala_fitness"
  postCalendarioDuplica(req, res)
})
dataRouter.get("/corsi/gestione", getCorsiGestione)
dataRouter.patch("/corsi/gestione", patchCorsiGestione)
dataRouter.get("/corsi/clienti-search", getCorsiClientiSearch)
dataRouter.get("/nuoto-libero", getNuotoLibero)
dataRouter.patch("/nuoto-libero", patchNuotoLibero)

dataRouter.get("/debug-consulenti", getDebugConsulenti)
dataRouter.get("/sql-status", getSqlStatus)
dataRouter.get("/dashboard", getDashboard)
dataRouter.get("/vendite-storico", getVenditeStorico)
dataRouter.get("/vendite-movimenti-andamento", getVenditeMovimentiCategoriaDurata)
dataRouter.get("/vendite-cross", getVenditeCross)
dataRouter.get("/totali-anni", requireAdmin, getTotaliAnni)
dataRouter.get("/dettaglio-mese", getDettaglioMese)
dataRouter.get("/dettaglio-anno", requireAdmin, getDettaglioAnno)
dataRouter.get("/clienti", getClienti)
dataRouter.get("/abbonamenti", getAbbonamenti)
dataRouter.get("/controllo-attivazione-phon", requireAdmin, getControlloAttivazionePhon)
dataRouter.get("/scuola-nuoto-rinnovi/meta", requireScuolaNuotoRinnovi, getScuolaNuotoRinnoviMeta)
dataRouter.get("/scuola-nuoto-rinnovi", requireScuolaNuotoRinnovi, getScuolaNuotoRinnovi)
dataRouter.post("/scuola-nuoto-rinnovi-invia", requireScuolaNuotoRinnovi, postScuolaNuotoRinnoviInvia)
dataRouter.get("/abbonamenti-attivi-analisi", requireAdmin, getAbbonamentiAttiviAnalisi)
dataRouter.get("/abbonamenti-attivi-contatti", requireAdmin, getAbbonamentiAttiviContatti)
dataRouter.get("/abbonamenti-scaduti-catalogo", requireAdminOrOperatore, getAbbonamentiScadutiCatalogo)
dataRouter.get("/abbonamenti-scaduti-contatti", requireAdminOrOperatore, getAbbonamentiScadutiContatti)
dataRouter.post("/abbonamenti-attivi-invia", requireAdminOrOperatore, postAbbonamentiAttiviInvia)
dataRouter.get("/abbonamenti-attivi-invii", requireAdmin, getAbbonamentiAttiviInvii)
dataRouter.delete("/abbonamenti-attivi-invii/:id", requireAdmin, deleteAbbonamentiAttiviInvio)
dataRouter.delete("/abbonamenti-attivi-invii", requireAdmin, deleteAbbonamentiAttiviInvii)
dataRouter.get("/mail-blacklist", requireAdmin, getMailBlacklist)
dataRouter.post("/mail-blacklist", requireAdmin, postMailBlacklist)
dataRouter.post("/mail-blacklist/import", requireAdmin, postMailBlacklistImport)
dataRouter.delete("/mail-blacklist", requireAdmin, deleteMailBlacklist)
dataRouter.get("/danza/attivi-oggi", requireAdminOrDanza, getDanzaAttiviOggi)
dataRouter.get("/referral-presentati", getReferralPresentati)
dataRouter.get("/budget", requireAdmin, getBudget)
dataRouter.post("/budget", requireAdmin, setBudget)
dataRouter.get("/budget-incentivi", requireAuth, getBudgetIncentivi)
dataRouter.get("/leads", getLeadsFromGestionale)
dataRouter.post("/leads/:id/assign-me", assignLeadToMe)
dataRouter.get("/abbonamenti-follow-up", getAbbonamentiFollowUp)
dataRouter.patch("/abbonamenti-follow-up/:abbonamentoId", updateAbbonamentiFollowUp)
dataRouter.get("/crm-appuntamenti", getCrmAppuntamenti)
dataRouter.get("/crm-appuntamenti-operatore", getCrmAppuntamentiOperatore)
dataRouter.get("/crm-appuntamenti-cliente", getCrmAppuntamentiCliente)
dataRouter.get("/convalidazioni", getConvalidazioni)
dataRouter.get("/convalidazioni-admin-all", requireAdmin, getConvalidazioniAdminAll)
dataRouter.post("/convalidazioni", setConvalidazione)
dataRouter.get("/ore-lavorate", getOreLavorate)
dataRouter.post("/ore-lavorate", postOraLavorata)
dataRouter.delete("/ore-lavorate/:id", deleteOraLavorata)
dataRouter.get("/report-consulenti", requireAuth, getReportConsulenti)
dataRouter.get("/cassa-movimenti-utenti", getCassaMovimentiUtenti)
dataRouter.get("/ricevute-utenti", getRicevuteUtenti)
dataRouter.post("/ricevute-utenti/invia", postInviaScontrino)
dataRouter.get("/incassi/riepilogo", requireAdminOrOperatore, getIncassiRiepilogo)
dataRouter.get("/incassi", requireAdminOrOperatore, getIncassi)
dataRouter.get("/campus", getCampus)
dataRouter.patch("/campus/:clienteId", patchCampusCliente)
dataRouter.patch("/campus/:clienteId/weeks/:weekKey", patchCampusWeekNote)
dataRouter.post("/campus/import-planning", requireAdminOrCampus, upload.single("file"), importCampusPlanningExcel)
