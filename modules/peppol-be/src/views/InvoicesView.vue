<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { PeppolPartySchema, blocking, fmtPrice, localIsoDay, vatRatesFor, type PeppolDocument, type PeppolDocumentInput, type PeppolProblem, type PeppolSettings } from '@zollify/shared';
import { Icon, ModalShell } from '@zollify/ui';
import {
  createDocument,
  copyDocument,
  creditDocument,
  deleteDocument,
  documentPdf,
  emailDocument,
  documentXml,
  documentXrechnung,
  errorText,
  fromCommission,
  fromOrder,
  fromSale,
  loadSources,
  type InvoiceSource,
  issueDocument,
  loadCustomers,
  loadDocument,
  loadDocuments,
  loadSettings,
  problemsOf,
  saveCustomer,
  sendDocument,
  setStatus,
  today,
  updateDocument,
  type Customer,
  type DocumentSummary,
} from '../api';
import { sdk } from '../runtime';
import CustomersModal from './CustomersModal.vue';
import DocumentEditor from './DocumentEditor.vue';

/**
 * Invoices and credit notes by the seller country's rules. Drafts, then
 * issued (numbered and frozen), sent over Peppol or as a file, paid.
 */
const docs = ref<DocumentSummary[] | null>(null);
const customers = ref<Customer[]>([]);
const settings = ref<PeppolSettings | null>(null);
const emailEnabled = ref(false);
const error = ref<string | null>(null);
const busy = ref(false);
const filter = ref<'all' | 'draft' | 'open' | 'paid'>('all');

async function refresh(): Promise<void> {
  try {
    const [d, c, s] = await Promise.all([loadDocuments(), loadCustomers(), loadSettings()]);
    docs.value = d;
    customers.value = c;
    settings.value = s.settings;
    emailEnabled.value = s.emailEnabled;
  } catch (err) {
    error.value = errorText(err, 'Could not load invoices.');
  }
}
onMounted(refresh);

const shown = computed(() =>
  (docs.value ?? []).filter((d) => filter.value === 'all' || (filter.value === 'draft' ? d.status === 'draft' : filter.value === 'paid' ? d.status === 'paid' : d.status === 'issued' || d.status === 'sent')),
);
// A Belgian invoice goes over Peppol, so the seller needs its Peppol address before the first one.
const ready = computed(() => !!settings.value?.name && (settings.value.country !== 'BE' || !!settings.value.peppolId));
const overdue = (d: DocumentSummary): boolean => d.kind === 'invoice' && (d.status === 'issued' || d.status === 'sent') && !!d.dueDate && d.dueDate < today();
const STATUS: Record<DocumentSummary['status'], string> = { draft: 'Draft', issued: 'Issued', sent: 'Sent', paid: 'Paid' };

// ── Editing ─────────────────────────────────────────────────────────────────
const open = ref<{ doc: PeppolDocument; problems: PeppolProblem[] } | null>(null);
async function openDoc(id: string): Promise<void> {
  try {
    const r = await loadDocument(id);
    open.value = { doc: r.document, problems: r.problems };
  } catch (err) {
    error.value = errorText(err, 'Could not open it.');
  }
}
function newInvoice(): void {
  const s = settings.value!;
  const due = localIsoDay(Date.now() + s.paymentDays * 86_400_000);
  open.value = {
    doc: {
      id: '',
      kind: 'invoice',
      number: null,
      status: 'draft',
      issueDate: today(),
      dueDate: due,
      currency: 'EUR',
      buyer: PeppolPartySchema.parse({ name: '', country: s.country, peppolScheme: s.country === 'DE' ? '9930' : '0208' }),
      buyerReference: '',
      orderReference: '',
      lines: [{ description: '', quantity: 1, unitCode: 'C62', unitPrice: 0, vatCategory: s.smallBusinessExempt ? 'E' : 'S', vatRate: s.smallBusinessExempt ? 0 : (vatRatesFor(s.country)[0] ?? 0) }],
      note: '',
      // A German invoice must say when it was delivered, also when that is today.
      ...(s.country === 'DE' ? { deliveryDate: today() } : {}),
      invoiceRef: null,
      saleId: null,
      paymentReference: null,
      createdAt: 0,
      updatedAt: 0,
      issuedAt: null,
    },
    problems: [],
  };
}

async function save(input: PeppolDocumentInput): Promise<PeppolDocument | null> {
  busy.value = true;
  error.value = null;
  try {
    const r = open.value!.doc.id ? await updateDocument(open.value!.doc.id, input) : await createDocument(input);
    open.value = { doc: r.document, problems: r.problems };
    await refresh();
    return r.document;
  } catch (err) {
    sdk().ui.toast(errorText(err, 'Could not save.'), { kind: 'error' });
    return null;
  } finally {
    busy.value = false;
  }
}
async function issue(input: PeppolDocumentInput): Promise<void> {
  const saved = await save(input);
  if (!saved) return;
  if (blocking(open.value!.problems).length) return void sdk().ui.toast('Fix the points listed first.', { kind: 'error' });
  if (!(await sdk().ui.confirm('Issuing takes the next number and freezes the document - corrections are made with a credit note.', 'Issue now?'))) return;
  busy.value = true;
  try {
    const r = await issueDocument(saved.id);
    open.value = { doc: r.document, problems: [] };
    sdk().ui.toast(`${r.document.kind === 'credit' ? 'Credit note' : 'Invoice'} ${r.document.number} issued.`, { kind: 'success' });
    await refresh();
  } catch (err) {
    const problems = problemsOf(err);
    if (problems.length) open.value = { doc: saved, problems };
    else sdk().ui.toast(errorText(err, 'Could not issue it.'), { kind: 'error' });
  } finally {
    busy.value = false;
  }
}
async function remove(): Promise<void> {
  if (!(await sdk().ui.confirm('The draft is deleted. Nothing was numbered, so nothing is missing from the sequence.', 'Discard draft?'))) return;
  await deleteDocument(open.value!.doc.id).catch(() => undefined);
  open.value = null;
  await refresh();
}
async function credit(): Promise<void> {
  try {
    const r = await creditDocument(open.value!.doc.id);
    open.value = { doc: r.document, problems: [] };
    await refresh();
  } catch (err) {
    sdk().ui.toast(errorText(err, 'Could not make a credit note.'), { kind: 'error' });
  }
}
async function send(): Promise<void> {
  busy.value = true;
  try {
    const r = await sendDocument(open.value!.doc.id);
    open.value = { doc: r.document, problems: [] };
    sdk().ui.toast(`Sent over Peppol${r.reference ? ` (${r.reference})` : ''}.`, { kind: 'success' });
    await refresh();
  } catch (err) {
    sdk().ui.toast(errorText(err, 'Could not send it.'), { kind: 'error', timeoutMs: 8000 });
  } finally {
    busy.value = false;
  }
}
async function download(): Promise<void> {
  const d = open.value!.doc;
  if (!d.id) return void sdk().ui.toast('Save the draft first.', { kind: 'error' });
  const xml = await documentXml(d.id);
  await sdk().ui.saveFile(`${(d.number ?? 'draft').replace(/[^\w-]+/g, '-')}.xml`, xml, 'application/xml');
}
// ── PDF: beside the form, or as a file ──────────────────────────────────────
/** An object URL of the open document's PDF while the preview is shown. */
const preview = ref<string | null>(null);
function closePreview(): void {
  if (preview.value) URL.revokeObjectURL(preview.value);
  preview.value = null;
}
/** A desk browser shows a PDF in the page; a phone or the Android app does not, and has no room beside the form. */
const canPreviewInPage = (): boolean => window.matchMedia('(min-width: 900px)').matches && (navigator as Navigator & { pdfViewerEnabled?: boolean }).pdfViewerEnabled !== false;
async function loadPreview(id: string): Promise<void> {
  const { blob } = await documentPdf(id);
  const old = preview.value;
  preview.value = URL.createObjectURL(blob);
  if (old) URL.revokeObjectURL(old);
}
async function togglePreview(input: PeppolDocumentInput): Promise<void> {
  if (preview.value) return closePreview();
  // A draft is saved first, so the preview is of what is in the form now.
  const d = open.value!.doc.status === 'draft' ? await save(input) : open.value!.doc;
  if (!d) return;
  try {
    // The preview is for looking only: where the page cannot show it, nothing is saved in its place.
    if (canPreviewInPage()) await loadPreview(d.id);
    else sdk().ui.toast('The preview needs a wider screen.' + (d.status === 'draft' ? '' : ' Use PDF to get the file.'));
  } catch (err) {
    sdk().ui.toast(errorText(err, 'Could not make the PDF.'), { kind: 'error' });
  }
}
async function savePdf(): Promise<void> {
  try {
    const { filename, blob } = await documentPdf(open.value!.doc.id);
    await sdk().ui.saveFile(filename, blob, 'application/pdf');
  } catch (err) {
    sdk().ui.toast(errorText(err, 'Could not make the PDF.'), { kind: 'error' });
  }
}
/** The PDF to another app - mail, a messenger - through the share sheet; saved as a file where there is none. */
async function sharePdf(): Promise<void> {
  try {
    const { filename, blob } = await documentPdf(open.value!.doc.id);
    if (!(await sdk().ui.shareFile(filename, blob, 'application/pdf'))) await sdk().ui.saveFile(filename, blob, 'application/pdf');
  } catch (err) {
    sdk().ui.toast(errorText(err, 'Could not share the PDF.'), { kind: 'error' });
  }
}
/** The email being written for the open invoice; null while the form is closed. */
const mailing = ref<{ to: string; message: string; copyToSelf: boolean } | null>(null);
async function emailPdf(): Promise<void> {
  const d = open.value!.doc;
  const mail = mailing.value!;
  busy.value = true;
  try {
    const r = await emailDocument(d.id, { ...mail, to: mail.to.trim() });
    mailing.value = null;
    open.value = { doc: r.document, problems: [] };
    await refresh();
    sdk().ui.toast(`${d.number} sent to ${mail.to.trim()}${mail.copyToSelf && !r.copied ? ' - your own copy could not be sent' : ''}.`, { kind: 'success' });
  } catch (err) {
    sdk().ui.toast(errorText(err, 'Could not send the email.'), { kind: 'error' });
  } finally {
    busy.value = false;
  }
}
async function saveXrechnung(): Promise<void> {
  const d = open.value!.doc;
  try {
    await sdk().ui.saveFile(`${d.number ?? 'draft'}-xrechnung.xml`, await documentXrechnung(d.id), 'application/xml');
  } catch (err) {
    const missing = problemsOf(err).map((p) => p.message);
    sdk().ui.toast(missing.length ? `Not an XRechnung yet: ${missing.join(' ')}` : errorText(err, 'Could not make the XRechnung.'), { kind: 'error', timeoutMs: 12000 });
  }
}
// The preview belongs to the open document: gone when it closes or another opens, redrawn when it is saved.
watch(
  () => [open.value?.doc.id, open.value?.doc.updatedAt] as const,
  ([id, at], [oldId, oldAt]) => {
    if (!preview.value) return;
    if (!id || id !== oldId) closePreview();
    else if (at !== oldAt) void loadPreview(id).catch(closePreview);
  },
);
onBeforeUnmount(closePreview);

async function status(s: 'sent' | 'paid' | 'issued'): Promise<void> {
  const r = await setStatus(open.value!.doc.id, s);
  open.value = { doc: r.document, problems: [] };
  await refresh();
}
async function saveAsCustomer(): Promise<void> {
  const buyer = open.value!.doc.buyer;
  if (!buyer.name) return;
  const existing = customers.value.find((c) => c.name === buyer.name);
  await saveCustomer(existing?.id ?? crypto.randomUUID(), buyer);
  customers.value = await loadCustomers();
  sdk().ui.toast(`${buyer.name} saved.`, { kind: 'success' });
}

// ── From a till sale ────────────────────────────────────────────────────────
const picking = ref(false);
const sales = computed(() =>
  sdk()
    .data.transactions.recent()
    .filter((t) => !t.revertedAt)
    .slice(0, 40),
);
/** Wholesale orders and commissions, asked for when the picker opens. */
const sources = ref<{ orders: InvoiceSource[]; commissions: InvoiceSource[] }>({ orders: [], commissions: [] });
async function pick(): Promise<void> {
  picking.value = true;
  sources.value = await loadSources().catch(() => ({ orders: [], commissions: [] }));
}
/** Opens the draft a source gave: from a sale, an order, a commission, or a copy of the open invoice. */
async function draftFrom(make: (again?: boolean) => Promise<{ document: PeppolDocument; problems: PeppolProblem[] }>): Promise<void> {
  picking.value = false;
  try {
    const r = await make().catch(async (err: unknown) => {
      // Invoiced before: a second one only when the seller means it.
      const body = (err as { body?: { error?: string; message?: string } } | null)?.body;
      if (body?.error !== 'already_invoiced') throw err;
      return (await sdk().ui.confirm(`${body.message} Make another invoice for it?`, 'Already invoiced', { confirm: 'Make another' })) ? make(true) : null;
    });
    if (!r) return;
    open.value = { doc: r.document, problems: r.problems };
    await refresh();
  } catch (err) {
    sdk().ui.toast(errorText(err, 'Could not make that invoice.'), { kind: 'error' });
  }
}

// ── Customers ───────────────────────────────────────────────────────────────
const showCustomers = ref(false);
</script>

<template>
  <section class="page invoices">
    <header>
      <h1>Invoices</h1>
      <div class="seg" role="group" aria-label="Show">
        <button v-for="f in (['all', 'draft', 'open', 'paid'] as const)" :key="f" type="button" :class="{ on: filter === f }" @click="filter = f">{{ { all: 'All', draft: 'Drafts', open: 'Unpaid', paid: 'Paid' }[f] }}</button>
      </div>
      <span class="grow" />
      <button type="button" @click="showCustomers = true"><Icon name="users" :size="14" /> Customers</button>
      <button type="button" :disabled="!ready" @click="pick"><Icon name="shopping-cart" :size="14" /> From an order or sale</button>
      <button type="button" class="primary" :disabled="!ready" @click="newInvoice"><Icon name="plus" :size="14" /> New invoice</button>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="settings && !ready" class="warn">Add your business name{{ settings.country === 'BE' ? ' and Belgian enterprise number' : '' }} to your Business profile first (Settings → Business profile). Payment details and the access point are under Settings → Invoices.</p>

    <p v-if="docs && !shown.length" class="empty">No invoices here yet.</p>
    <ul v-else-if="docs" class="list">
      <li v-for="d in shown" :key="d.id">
        <button type="button" class="row" @click="openDoc(d.id)">
          <strong>{{ d.number ?? 'Draft' }}</strong>
          <span>{{ d.kind === 'credit' ? 'Credit note · ' : '' }}{{ d.buyer || 'No buyer yet' }}</span>
          <span class="when">{{ d.issueDate }}<template v-if="d.dueDate && d.kind === 'invoice'"> · due {{ d.dueDate }}</template></span>
          <span :class="['pill', d.status, { late: overdue(d) }]">{{ overdue(d) ? 'Overdue' : STATUS[d.status] }}</span>
          <strong class="amount">{{ d.kind === 'credit' ? '-' : '' }}{{ fmtPrice(d.total, d.currency) }}</strong>
        </button>
      </li>
    </ul>

    <DocumentEditor
      v-if="open"
      :key="open.doc.id + open.doc.status + open.doc.updatedAt"
      :doc="open.doc"
      :problems="open.problems"
      :customers="customers"
      :small-business="!!settings?.smallBusinessExempt"
      :country="settings?.country ?? 'BE'"
      :busy="busy"
      @close="open = null"
      @save="save"
      @issue="issue"
      @remove="remove"
      @credit="credit"
      @copy="draftFrom(() => copyDocument(open!.doc.id))"
      @send="send"
      :preview="preview"
      @download="download"
      @preview="togglePreview"
      @pdf="savePdf"
      @share="sharePdf"
      @email="mailing = { to: open!.doc.buyer.email, message: '', copyToSelf: false }"
      :email-enabled="emailEnabled"
      @xrechnung="saveXrechnung"
      @status="status"
      @save-customer="saveAsCustomer"
    />

    <ModalShell v-if="picking" title="Make an invoice from" @close="picking = false">
      <template v-if="sources.orders.length">
        <h3>Wholesale orders</h3>
        <p class="hint">The trade customer becomes the buyer; the lines carry the order's trade prices, without VAT.</p>
        <ul class="sales">
          <li v-for="o in sources.orders" :key="o.id">
            <button type="button" @click="draftFrom((again) => fromOrder(o.id, again))">
              <span>Order {{ o.number }} · {{ o.status }}</span>
              <span class="items">{{ o.customer }}<template v-if="o.invoiced"> · {{ o.invoiced === 'draft' ? 'draft invoice' : o.invoiced }}</template></span>
              <strong>{{ fmtPrice(o.total, o.currency) }}</strong>
            </button>
          </li>
        </ul>
      </template>
      <template v-if="sources.commissions.length">
        <h3>Commissions</h3>
        <p class="hint">One line: the piece at its price, which includes VAT. Add the buyer's address next.</p>
        <ul class="sales">
          <li v-for="c in sources.commissions" :key="c.id">
            <button type="button" @click="draftFrom((again) => fromCommission(c.id, again))">
              <span>{{ c.customer || 'Customer' }}</span>
              <span class="items">{{ c.title }} · {{ c.status.replace('_', ' ') }}<template v-if="c.invoiced"> · {{ c.invoiced === 'draft' ? 'draft invoice' : c.invoiced }}</template></span>
              <strong>{{ fmtPrice(c.total, c.currency) }}</strong>
            </button>
          </li>
        </ul>
      </template>
      <h3>Till sales</h3>
      <p class="hint">For a business customer who paid at the till and needs a proper invoice. The lines and VAT come from the sale; add the buyer next.</p>
      <ul class="sales">
        <li v-for="t in sales" :key="t.id">
          <button type="button" @click="draftFrom((again) => fromSale(t.id, again))">
            <span>{{ new Date(t.timestamp).toLocaleString() }}</span>
            <span class="items">{{ t.items.map((i) => `${i.qty} × ${i.title}`).join(', ') }}</span>
            <strong>{{ fmtPrice(t.total, t.currency) }}</strong>
          </button>
        </li>
      </ul>
    </ModalShell>

    <ModalShell v-if="mailing && open" :title="`Email ${open.doc.number}`" @close="mailing = null">
      <form class="mail" @submit.prevent="emailPdf">
        <p class="hint">The invoice goes as a PDF attachment. Replies come to your own address.</p>
        <label><span>To</span><input v-model="mailing.to" type="email" required autocomplete="email" placeholder="buyer@example.com" /></label>
        <label><span>Message (optional)</span><textarea v-model="mailing.message" rows="5" maxlength="4000" placeholder="Leave empty for a short standard text in the invoice's language." /></label>
        <label v-if="settings?.email" class="check"><input v-model="mailing.copyToSelf" type="checkbox" /> <span>Send a copy to {{ settings.email }}</span></label>
      </form>
      <template #footer>
        <button type="button" class="quiet" @click="mailing = null">Cancel</button>
        <button type="button" class="primary" :disabled="busy || !mailing.to.trim()" @click="emailPdf">Send</button>
      </template>
    </ModalShell>

    <CustomersModal v-if="showCustomers" :customers="customers" :country="settings?.country ?? 'BE'" @close="showCustomers = false" @changed="customers = $event" />
  </section>
</template>

<style scoped>
.invoices { display: flex; flex-direction: column; gap: .8rem; max-width: 64rem; }
header { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
h1 { margin: 0; font-size: 1.35rem; margin-right: .5rem; }
header button { display: inline-flex; align-items: center; gap: .35rem; min-height: 2.3rem; font-size: .84rem; }
.grow { flex: 1; }
.seg { display: inline-flex; gap: .15rem; padding: .15rem; border-radius: 8px; background: var(--zfy-bg, #f1f4f6); }
.seg button { border: 0; background: none; min-height: 2rem; padding: .1rem .7rem; border-radius: 6px; color: var(--zfy-muted, #5a6472); }
.seg button.on { background: var(--zfy-surface, #fff); color: var(--zfy-ink, #1a2230); font-weight: 600; }
.error { margin: 0; color: var(--zfy-danger, #c6512f); }
.warn { margin: 0; color: var(--zfy-warning-ink, #8a5a1e); }
.mail { display: flex; flex-direction: column; gap: .6rem; }
.mail label { display: flex; flex-direction: column; gap: .2rem; font-size: .84rem; }
.mail label.check { flex-direction: row; align-items: center; gap: .4rem; }
.mail textarea { resize: vertical; }
.hint { margin: 0 0 .5rem; color: var(--zfy-muted, #5a6472); font-size: .84rem; }
.empty { margin: 0; padding: 1.5rem; text-align: center; color: var(--zfy-muted, #5a6472); border: 1px dashed var(--zfy-line, #d6dde4); border-radius: 12px; }
.list { list-style: none; margin: 0; padding: 0; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; background: var(--zfy-surface, #fff); overflow: hidden; }
.list li + li { border-top: 1px solid var(--zfy-line, #d6dde4); }
.row { width: 100%; display: grid; grid-template-columns: 9rem 1fr auto auto 7rem; gap: .8rem; align-items: center; padding: .7rem 1rem; border: 0; background: none; text-align: left; font-size: .88rem; }
.row:hover { background: var(--zfy-bg, #f1f4f6); }
.when { color: var(--zfy-muted, #5a6472); font-size: .8rem; }
.amount { text-align: right; font-variant-numeric: tabular-nums; }
.pill { font-size: .66rem; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; padding: .12rem .5rem; border-radius: 999px; background: var(--zfy-bg, #f1f4f6); color: var(--zfy-muted, #5a6472); }
.pill.sent { background: var(--zfy-signal-soft, #e4ecf6); }
.pill.paid { background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); }
.pill.late { background: var(--zfy-signal-soft, #f6e5df); color: var(--zfy-danger, #c6512f); }
h3 { margin: .9rem 0 .2rem; font-size: .9rem; }
h3:first-child { margin-top: 0; }
.sales { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .3rem; max-height: 40vh; overflow-y: auto; }
.sales button { width: 100%; display: grid; grid-template-columns: 10rem 1fr auto; gap: .6rem; text-align: left; font-size: .84rem; padding: .5rem .6rem; }
.sales .items { color: var(--zfy-muted, #5a6472); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 720px) { .row { grid-template-columns: 1fr auto; } .row .when { display: none; } }
</style>
