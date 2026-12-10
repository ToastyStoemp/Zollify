import type { PeppolSeller, PeppolDocument, PeppolDocumentInput, PeppolParty, PeppolProblem, PeppolSettings, PeppolTotals } from '@zollify/shared';
import { localIsoDay } from '@zollify/shared';
import { sdk } from './runtime';

/** Typed calls to this module's server half (/api/m/peppol-be/…). */

export interface DocumentSummary {
  id: string;
  kind: 'invoice' | 'credit';
  number: string | null;
  status: PeppolDocument['status'];
  issueDate: string;
  dueDate: string | null;
  buyer: string;
  total: number;
  currency: string;
  sentVia: PeppolDocument['sentVia'] | null;
}
export interface AccessPointInfo {
  provider: string;
  sandbox: boolean;
  accountRef: string;
  hasKey: boolean;
}
export interface ProviderInfo {
  id: string;
  name: string;
  site: string;
  note: string;
  manual?: boolean;
}
export type Customer = PeppolParty & { id: string };

/**
 * `settings` is what invoices are made from; `overrides` is what this business
 * stored (blank seller fields follow the Business profile); `fromProfile` is what
 * the profile gives.
 */
export interface SettingsReply {
  settings: PeppolSettings;
  overrides: PeppolSettings;
  fromProfile: PeppolSeller;
}
export const loadSettings = (): Promise<SettingsReply & { accessPoint: AccessPointInfo | null; providers: ProviderInfo[]; emailEnabled: boolean }> => sdk().http.get('settings');
export const saveSettings = (s: PeppolSettings): Promise<SettingsReply> => sdk().http.put('settings', s);
export const saveAccessPoint = (ap: { provider: string; apiKey: string; accountRef: string; sandbox: boolean } | null): Promise<{ accessPoint: AccessPointInfo | null }> =>
  sdk().http.put('access-point', ap ?? { provider: null });

export const loadCustomers = async (): Promise<Customer[]> => (await sdk().http.get<{ customers: Customer[] }>('customers')).customers;
export const saveCustomer = (id: string, c: PeppolParty): Promise<{ customer: Customer }> => sdk().http.put(`customers/${encodeURIComponent(id)}`, c);
/** The wholesale module's trade customers as invoice parties, to copy one over. */
export const loadWholesaleCustomers = async (): Promise<PeppolParty[]> => (await sdk().http.get<{ customers: PeppolParty[] }>('wholesale-customers')).customers;
export const deleteCustomer = (id: string): Promise<unknown> => sdk().http.del(`customers/${encodeURIComponent(id)}`);
export const lookupPeppol = (scheme: string, id: string): Promise<{ registered: boolean | null; name: string | null; message?: string }> =>
  sdk().http.get(`lookup?scheme=${encodeURIComponent(scheme)}&id=${encodeURIComponent(id)}`);

export const loadDocuments = async (): Promise<DocumentSummary[]> => (await sdk().http.get<{ documents: DocumentSummary[] }>('documents')).documents;
export const loadDocument = (id: string): Promise<{ document: PeppolDocument; totals: PeppolTotals; problems: PeppolProblem[] }> => sdk().http.get(`documents/${encodeURIComponent(id)}`);
export const createDocument = (input: PeppolDocumentInput): Promise<{ document: PeppolDocument; problems: PeppolProblem[] }> => sdk().http.post('documents', input);
export const updateDocument = (id: string, input: PeppolDocumentInput): Promise<{ document: PeppolDocument; problems: PeppolProblem[] }> =>
  sdk().http.put(`documents/${encodeURIComponent(id)}`, input);
export const deleteDocument = (id: string): Promise<unknown> => sdk().http.del(`documents/${encodeURIComponent(id)}`);
export const issueDocument = (id: string): Promise<{ document: PeppolDocument }> => sdk().http.post(`documents/${encodeURIComponent(id)}/issue`);
export const creditDocument = (id: string): Promise<{ document: PeppolDocument }> => sdk().http.post(`documents/${encodeURIComponent(id)}/credit`);
export const setStatus = (id: string, status: 'sent' | 'paid' | 'issued'): Promise<{ document: PeppolDocument }> => sdk().http.post(`documents/${encodeURIComponent(id)}/status`, { status });
export const sendDocument = (id: string): Promise<{ document: PeppolDocument; reference: string | null }> => sdk().http.post(`documents/${encodeURIComponent(id)}/send`);
export const emailDocument = (id: string, mail: { to: string; message: string; copyToSelf: boolean }): Promise<{ document: PeppolDocument; copied: boolean }> =>
  sdk().http.post(`documents/${encodeURIComponent(id)}/email`, mail);
/** `again`: make another invoice although one was issued for it already. */
export const fromSale = (saleId: string, again = false): Promise<{ document: PeppolDocument; problems: PeppolProblem[] }> => sdk().http.post(`from-sale/${encodeURIComponent(saleId)}`, { again });
type Drafted = Promise<{ document: PeppolDocument; problems: PeppolProblem[] }>;
/** What an invoice can be made from besides a till sale; empty lists where the module is off. */
export interface InvoiceSource {
  id: string;
  /** An order's number, or a commission's title. */
  number?: number;
  title?: string;
  status: string;
  customer: string;
  total: number;
  currency: string;
  /** The invoice already made from it: its number, or "draft". */
  invoiced: string | null;
}
export const loadSources = (): Promise<{ orders: InvoiceSource[]; commissions: InvoiceSource[] }> => sdk().http.get('sources');
export const fromOrder = (id: string, again = false): Drafted => sdk().http.post(`from-order/${encodeURIComponent(id)}`, { again });
export const fromCommission = (id: string, again = false): Drafted => sdk().http.post(`from-commission/${encodeURIComponent(id)}`, { again });
export const copyDocument = (id: string): Drafted => sdk().http.post(`documents/${encodeURIComponent(id)}/copy`);
/** The invoice PDF (Factur-X: the invoice data travels inside it), as a file to show or save. */
export async function documentPdf(id: string): Promise<{ filename: string; blob: Blob }> {
  const r = await sdk().http.get<{ filename: string; pdf: string }>(`documents/${encodeURIComponent(id)}/pdf`);
  return { filename: r.filename, blob: new Blob([Uint8Array.from(atob(r.pdf), (c) => c.charCodeAt(0))], { type: 'application/pdf' }) };
}
/** The invoice as XRechnung XML. Fails with the list of what it lacks when it cannot be one. */
export const documentXrechnung = (id: string): Promise<string> => sdk().http.get<string>(`documents/${encodeURIComponent(id)}/xrechnung`);
/** The UBL as text, for saving as a file. */
export const documentXml = (id: string): Promise<string> => sdk().http.get<string>(`documents/${encodeURIComponent(id)}/xml`);

export function errorText(err: unknown, fallback: string): string {
  const body = (err as { body?: { message?: string; problems?: PeppolProblem[] } } | null)?.body;
  return body?.message ?? (err instanceof Error ? err.message : fallback);
}
export const problemsOf = (err: unknown): PeppolProblem[] => (err as { body?: { problems?: PeppolProblem[] } } | null)?.body?.problems ?? [];
export const today = (): string => localIsoDay();
