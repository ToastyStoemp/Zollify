# France: booth stock to a Swiss fair - export, definitive export, re-import

Research notes (December 2026) for a possible `customs-fr` module, the French
counterpart of `modules/customs-de`. The case is the same one `customs-de`
covers: a business established in France drives its own booth stock to a fair
in Switzerland, sells part of it there, and brings the unsold rest back.

The legal frame is the Union Customs Code (UCC), so it matches Germany; only the
systems, codes and the French VAT layer differ. Items marked **unverified**
should be confirmed with a customs advisory cell (see section 6) before a real
filing.

## 1. Export: DELTA IE

- **System.** DELTA IE (export side) and SDS (exit recording) went live on
  4 November 2025 and replace DELTA G/X and ECS; they are France's AES.
  DELTA G stopped accepting standard export declarations on 30 June 2026.
  - <https://www.douane.gouv.fr/fiche/lexportation-et-le-suivi-de-la-sortie-delta-ie-volet-export-et-sds>
  - <https://www.douane.gouv.fr/sites/default/files/2026-06/01/notice-aux-operateurs-DELTA_IE_SDS_01-06-26.pdf>
- **Filing yourself (DTI).** DELTA IE has a web entry mode (DTI) on
  douane.gouv.fr after creating an account - the French counterpart of
  IAA-Plus. The alternative is EDI through certified software. No fee or
  software is mentioned; that it is free is **inferred, not stated**.
  - DGDDI instruction on the customs declaration, p. 6:
    <https://www.douane.gouv.fr/sites/default/files/ba_files/da/2025-02/Instruction%20d%C3%A9claration%20en%20douane.pdf>
  - DTI manual for export declarants:
    <https://www.douane.gouv.fr/sites/default/files/2025-12/03/Manuel%20DELTA%20IE-Volet%20Export%20D%C3%A9clarants%20DTI.pdf>
- **What the declarant needs.**
  - A personal douane.gouv.fr account.
  - An authorisation (habilitation) for the DELTA IE service, granted by the
    company's account manager:
    <https://www.douane.gouv.fr/service-en-ligne/declaration-en-douane-import-et-export-delta-ie>
  - An EORI FR, free through SOPRANO. France is moving EORI from SIRET to
    SIREN, SIREN-only from about 1 July 2026, so the module should store
    `FR` + SIREN:
    <https://www.douane.gouv.fr/sites/default/files/2026-03/05/info_eori_siren_france_esame.pdf>
- **Low-value route.** UCC-DA Art. 137(1) allows an oral export declaration
  for commercial goods worth up to EUR 1,000 or 1,000 kg net. It produces no
  MRN, which weakens both the VAT exit proof and the re-import link, so file
  in DTI anyway. Whether a border office accepts an oral declaration for booth
  stock is **unverified**.

## 2. Temporary export for the fair

- **Procedure code 2300**, as in Germany. The DGDDI instruction (p. 10) lists
  regime 23, "exportation temporaire en vue d'un retour ultérieur en l'état",
  with exhibitions as its example. DELTA E release 2.13 (December 2026) fixes
  a bug in follow-up declarations after a 23 00 export, so the case is in use:
  <https://www.douane.gouv.fr/fiche/lexportation-delta-ie-volet-export>
- **INF3.** Needed only when the goods come back through another office or
  Member State (Annex 62-02 of the UCC-IA; old cerfa 11021*03). Coming back
  into France with the export MRN does not need it. Whether DELTA IE handles
  INF3 electronically is **unverified**.
- **ATA carnet: not usable.** Goods meant to be sold on site are excluded.
  It only fits booth equipment that is not for sale (France issues e-ATA
  carnets since 1 June 2026, Switzerland included).
  - <https://www.entreprises.cci-paris-idf.fr/fiches-pratiques/carnet-ata-lexportation-temporaire-simplifiee>
  - <https://www.douane.gouv.fr/fiche/carnet-ata-admission-temporairetemporary-admission-ou-e-ata>

## 3. Definitive export of the sold part

- **Conversion.** Code 23 marks an intended return; it is not a procedure with
  a deadline to discharge. No French notice for converting it into a
  definitive export was found: what is sold is simply never re-imported.
  **Unverified** - the same open question as the `23+00` note in
  `modules/customs-de/IAA-PLUS-GUIDE.md`.
- **Exit proof.** The electronic exit record in SDS replaces the stamp on copy
  3 of the paper declaration. Alternative proof is listed in CGI Annexe III
  art. 74: <https://bofip.impots.gouv.fr/bofip/2266-PGP.html>
- **VAT on the sales** (reasoning, not a source - have an accountant confirm):
  - Sales at the Swiss booth take place in Switzerland. They are outside
    French VAT and fall under Swiss VAT, so the "Exonération de TVA, article
    262 I du CGI" mention does not apply to them.
  - Moving one's own stock from France to Switzerland is not a sale; 262 I
    applies only when a Swiss buyer is invoiced from France.
  - A micro-entreprise without VAT (franchise en base) writes "TVA non
    applicable, art. 293 B du CGI" on its French invoices.

## 4. Re-import of the unsold stock

- **Procedure code 6123** (61: re-import with release for free circulation;
  23: the previous regime), with additional code **F01** (duty relief, UCC
  Art. 203) or **F22** (duty, VAT and excise relief, Art. 203 and VAT
  Directive Art. 143(1)(e)). Instruction pp. 13 and 21-22. Which one French
  practice expects is **unverified**.
- **Filing.** In DELTA IE, import side, through DTI. DELTA H7 is only for
  low-value e-commerce.
- **Link to the export.** Previous document of type `NMRN` with the export
  MRN (instruction p. 24). Applying that to a 23 to 61 re-import is our
  reading of the text.
- **VAT.** Goods coming back unchanged and qualifying for duty relief are
  exempt from import VAT (CGI art. 291 III 1°):
  <https://www.douane.gouv.fr/index.php/fiche/les-exonerations-de-tva-limportation>
  The French import VAT reverse charge (FR7 reference with the VAT number;
  `G0008` for a business without a VAT number, instruction p. 37) only matters
  for taxed imports.

## 5. Swiss side

Nothing changes compared with goods coming from Germany: import into
Switzerland for sale with Swiss import VAT (8.1%), and temporary admission with
forms 11.73 / 11.87 for what is not sold:
<https://www.bazg.admin.ch/fr/declaration-douane-admission-temporaire>.
Swiss import filing moves from e-dec to Passar between Q2 2026 and Q1 2027:
<https://www.bazg.admin.ch/fr/liste-de-controle-importation-entreprises>.
The CHF 100,000 worldwide-turnover threshold for Swiss VAT registration is
from general knowledge, **not a fetched source**.

## 6. Practical

- **Offices.** The export is declared at the office where the business is
  established. Exit is through a French road crossing on the Swiss border:
  Saint-Julien-Bardonnex (24/7), Ferney-Voltaire and Vallard-Thônex
  (6:00-20:00). Basel / Saint-Louis is **unverified** for this.
  <https://www.douane.gouv.fr/en/node/12365>
- **Free advice.** The Cellules Conseil aux Entreprises in the regional PAEs
  answer questions like the unverified ones above; book a meeting first:
  <https://www.douane.gouv.fr/les-cellules-conseil-aux-entreprises>
- **Fallback.** If DELTA IE is down, the backup procedure is in the
  instruction of 18 January 2026:
  <https://www.douane.gouv.fr/sites/default/files/ba_files/da/2026-01/La%20proc%C3%A9dure%20de%20secours%20DELTA%20IE.pdf>

## Open questions for the PAE

1. Is DTI free of charge?
2. Does a 2300 export need any act to become definitive for the sold part?
3. F01 or F22 on the 6123 re-import?
4. Does DELTA IE handle INF3 electronically?
5. Will a border office accept an oral declaration for booth stock under
   EUR 1,000?

## What a `customs-fr` module would change compared with `customs-de`

- Declarant settings: EORI as `FR` + SIREN; DELTA IE habilitation noted.
- Codes: 2300 on export; 6123 with F01/F22 and an `NMRN` previous document on
  re-import.
- A DTI filing sheet in place of the IAA-Plus sheet, and a French guide
  written from a real filing run, like `IAA-PLUS-GUIDE.md`.
- Proforma, packing list and the sold / unsold split carry over unchanged.
