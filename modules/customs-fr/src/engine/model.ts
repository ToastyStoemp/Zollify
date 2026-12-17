/**
 * Customs (France / DELTA IE) state model.
 *
 * Deliberately thin: this module has no verified DELTA IE test access, so it
 * does not generate or submit a DELTA IE export or re-import declaration. It
 * prepares the data and paperwork the declarant needs to fill in the DTI web
 * form on douane.gouv.fr (or hand to a customs broker), and tracks the export
 * MRN so the eventual re-import can reference it. Background and sources:
 * docs/france-customs.md.
 */

export interface CustomsFrMeta {
  event: string;
  eventDateStart: string;
  eventDateEnd: string;
  eventLocation: string;
  /** Customs office where the business is established - where the export is declared, e.g. "Lyon Port Edouard Herriot". */
  exportOffice: string;
  /** EORI number of the exporter, required on the DELTA IE export declaration. In France: FR + SIREN. */
  eori: string;
  /**
   * DECO - numéro de relation de dédouanement: the clearance relationship customs gives a business for
   * declaring through one office. First field of every DELTA IE declaration; the export office follows from it.
   */
  deco: string;
  /** MRN DELTA IE assigns to the export declaration; carried forward so the re-import can reference it. */
  exportMrn: string;
  /** Box 17a - where the goods are going, e.g. "CH". Derived from the event's venue. */
  destinationCountry: string;
  /** Box 18/25 - mode of transport, e.g. "3 - Road". */
  transportMode: string;
  /** Box 18 - vehicle registration / plate number. */
  vehicleReg: string;
  /** Box 6 - number of packages (boxes/crates), not item count. */
  totalPackages: number;
  /** Box 7 - your own reference, optional. */
  referenceNumber: string;
  /** Box 21 - nationality of the active means of transport, e.g. "FR". */
  transportNationality: string;
  /** Box 29 - customs office of exit; the French road crossing on the Swiss border, e.g. "Saint-Julien-Bardonnex". */
  exitOffice: string;
  /** Box 54 - place the declaration is made, for the signature block. */
  placeOfDeclaration: string;
  /** LRN - your own unique reference for this declaration, required by DELTA IE (not optional like referenceNumber/UCR). */
  lrn: string;
  /** Nature-of-transaction code, e.g. "32" (goods on approval/consignment). Unconfirmed for DELTA IE. */
  natureOfTransaction: string;
  /** Consignee - who receives the goods at the event. */
  consigneeName: string;
  consigneeStreet: string;
  consigneePostcode: string;
  consigneeCity: string;
  consigneeCountry: string;
  currency: string;
  /** Delivery term shown on the proforma invoice, e.g. "EXW Lyon" (Incoterms 2020) - self-transported, self-consigned goods have no real buyer/seller split, so EXW at the exporter's own address is the defensible default. */
  incoterms: string;
}

export interface CustomsFrDeclarant {
  companyName: string;
  fullName: string;
  street: string;
  street2: string;
  postCodeCity: string;
  countryOfOrigin: string;
  phone: string;
  email: string;
  /** Seller VAT/tax identifier - expected on an EU-compliant invoice, distinct from the EORI. */
  vatId: string;
}

export interface CustomsFrVariant {
  name?: string;
  sku?: string;
  price?: number | string | null;
  weightG?: number | string | null;
  unlisted?: boolean;
  amount?: number;
  soldQty?: number;
  soldValue?: number;
  /** Overrides the product's material for this variant only, when set. */
  material?: string;
}

export interface CustomsFrProduct {
  id?: string;
  title?: string;
  sku?: string;
  type?: string;
  forSale?: boolean;
  unlisted?: boolean;
  price?: number | string | null;
  weightG?: number | string | null;
  /** Free text - this module does not look up or verify tariff rates. */
  tariffNo?: string;
  originCountry?: string;
  /** Year an art print was produced - shown as "Title (Year)" on the packing list. */
  year?: number;
  /** Material composition - shown as "Title - Material" on the packing list.
   *  A variant's own material (CustomsFrVariant.material) overrides this. */
  material?: string;
  /** Brought to the event (what was declared for export). */
  amount: number;
  /** Sold at the event, so not coming back to France. */
  soldQty: number;
  soldValue: number;
  variants?: CustomsFrVariant[];
}

export interface CustomsFrState {
  meta: CustomsFrMeta;
  declarant: CustomsFrDeclarant;
  products: CustomsFrProduct[];
}

export function defaultCustomsFrMeta(): CustomsFrMeta {
  return {
    event: '',
    eventDateStart: '',
    eventDateEnd: '',
    eventLocation: '',
    exportOffice: '',
    eori: '',
    deco: '',
    exportMrn: '',
    destinationCountry: '',
    transportMode: '3 - Road',
    vehicleReg: '',
    totalPackages: 1,
    referenceNumber: '',
    transportNationality: 'FR',
    exitOffice: '',
    placeOfDeclaration: '',
    lrn: '',
    natureOfTransaction: '32',
    consigneeName: '',
    consigneeStreet: '',
    consigneePostcode: '',
    consigneeCity: '',
    consigneeCountry: '',
    currency: 'EUR',
    incoterms: '',
  };
}

export function defaultCustomsFrDeclarant(): CustomsFrDeclarant {
  return {
    companyName: '',
    fullName: '',
    street: '',
    street2: '',
    postCodeCity: '',
    countryOfOrigin: 'France',
    phone: '',
    email: '',
    vatId: '',
  };
}
