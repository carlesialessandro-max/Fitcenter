-- Blocco corso FitCenter: reintegro omaggio su IscrizioniOmaggioPrenotazione.
-- Eseguire in SSMS sul database dbgym da un login amministratore.
--
-- USE [dbgym];
-- GO

GRANT SELECT, UPDATE ON dbo.IscrizioniOmaggioPrenotazione TO [fitcenter_api_write];
GO
