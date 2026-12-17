<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { EMPTY_RECEIPT_SOCIALS, checkPickedFile, receiptFooterLinks, type ReceiptSocials, type Transaction } from '@zollify/shared';
import { CountryPicker } from '@zollify/ui';
import { LOGO_SIZES, asLogoSize, sizePrintLogo, type LogoSize, RECEIPT_FIELD_DEFAULTS, receiptFields, type ReceiptField, LOGO_MAX_PX, RECEIPT_KEYS, buildReceiptLines, processLogoFile, processLogoForScreen, withProfileFallback, type ArtistInfo, type ReceiptLine } from '../receipt';
import { getSetting, setSetting } from '../lib/settings';
import { NEEDS_SYNC_ACCOUNT, localOnly, sdk } from '../runtime';
import { pushBranding, pushReceiptToggles, serverSocials } from '../lib/branding';
import { receiptQrPng } from '../lib/after-sale';
import ReceiptPreview from '../components/ReceiptPreview.vue';

/**
 * Receipts - ZollTool's settings: who is on the receipt, the default VAT
 * number plus per-country registrations (the event's country picks one), a
 * footer, the logo, auto-print, and a live preview of a sample sale so the
 * effect of every field is visible before anything is printed.
 *
 * Who is on the receipt is the Business profile. A field here is kept only when
 * the receipt must say something different, so it is shown as a placeholder
 * until then. Webstore and socials are edited in the profile too; only the
 * switches for showing them live here.
 */

/** The business profile's identity, as the placeholder of each field and the fallback printed when one is left blank. */
const profile = sdk().account()?.profile.artist;
const ARTIST_FIELDS = ['companyName', 'fullName', 'street', 'street2', 'postCodeCity', 'countryOfOrigin', 'phone', 'email'] as const;

const artist = reactive<Required<Pick<ArtistInfo, 'companyName' | 'fullName' | 'street' | 'street2' | 'postCodeCity' | 'countryOfOrigin' | 'phone' | 'email' | 'vatNumber'>> & { vatNumbers: { country: string; vatNumber: string }[] }>({
  companyName: '',
  fullName: '',
  street: '',
  street2: '',
  postCodeCity: '',
  countryOfOrigin: '',
  phone: '',
  email: '',
  vatNumber: '',
  vatNumbers: [],
});
const footerText = ref('');
const autoPrint = ref(false);
const printQr = ref(true);
const compactPrint = ref(true);
/** Optional header fields: ticked ones print. The bare minimum is the default. */
const fields = reactive<Record<ReceiptField, boolean>>({ ...RECEIPT_FIELD_DEFAULTS });
/** A sample QR for the preview; same size and placement as a real one. */
const sampleQrB64 = ref('');
const logoB64 = ref('');
const printLogoB64 = ref('');
const logoSize = ref<LogoSize>('medium');
/** The print logo at the chosen size, for the preview. */
const sizedLogoB64 = ref('');
watch([printLogoB64, logoSize], async ([b64, size]) => (sizedLogoB64.value = await sizePrintLogo(b64, size)), { immediate: true });
const saved = ref(false);
const socials = reactive<ReceiptSocials>({ ...EMPTY_RECEIPT_SOCIALS });
const socialsSaved = ref(false);
const error = ref<string | null>(null);

onMounted(async () => {
  try {
    const stored = (await getSetting<ArtistInfo>(RECEIPT_KEYS.artist)) ?? {};
    // Blank fields follow the business profile; only what was typed over it is kept.
    for (const k of ARTIST_FIELDS) artist[k] = stored[k] ?? '';
    artist.vatNumber = stored.vatNumber ?? '';
    artist.vatNumbers = (stored.vatNumbers ?? []).map((v) => ({ country: v.country ?? '', vatNumber: v.vatNumber ?? '' }));
    footerText.value = (await getSetting<string>(RECEIPT_KEYS.footerText)) ?? '';
    autoPrint.value = (await getSetting<boolean>(RECEIPT_KEYS.autoPrint)) ?? false;
    printQr.value = !localOnly() && ((await getSetting<boolean>(RECEIPT_KEYS.printQr)) ?? true);
    compactPrint.value = (await getSetting<boolean>(RECEIPT_KEYS.compactPrint)) ?? true;
    Object.assign(fields, receiptFields(await getSetting(RECEIPT_KEYS.fields)));
    sampleQrB64.value = (await receiptQrPng('SAMPLEsampleSAMPLE0000')) ?? '';
    logoB64.value = (await getSetting<string>(RECEIPT_KEYS.logoScreenB64)) ?? '';
    printLogoB64.value = (await getSetting<string>(RECEIPT_KEYS.logoB64)) ?? '';
    logoSize.value = asLogoSize(await getSetting(RECEIPT_KEYS.logoSize));
    const remote = await serverSocials();
    if (remote) Object.assign(socials, remote);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not load receipt settings.';
  }
});

/**
 * Two versions of the logo are stored: the print copy is flattened onto white
 * (thermal printers have no alpha), the screen copy keeps transparency.
 */
async function chooseLogo(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  error.value = null;
  try {
    const problem = await checkPickedFile('pickedImage', file);
    if (problem) throw new Error(problem);
    const [print, screen] = await Promise.all([processLogoFile(file), processLogoForScreen(file)]);
    await setSetting(RECEIPT_KEYS.logoB64, print);
    await setSetting(RECEIPT_KEYS.logoScreenB64, screen);
    logoB64.value = screen;
    printLogoB64.value = print;
    await shareBranding({ logo: screen });
    sdk().ui.toast('Logo updated.', { kind: 'success' });
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not read that image.';
  }
}
async function clearLogo(): Promise<void> {
  await setSetting(RECEIPT_KEYS.logoB64, '');
  await setSetting(RECEIPT_KEYS.logoScreenB64, '');
  logoB64.value = '';
  printLogoB64.value = '';
  await shareBranding({ logo: null });
}

/**
 * The online receipt and customer displays use the same logo and footer;
 * failing to share them never undoes the local save.
 */
async function shareBranding(patch: { logo?: string | null; footer?: string | null }): Promise<void> {
  // On this phone only the logo and footer live on the phone; there is no online receipt to share them with.
  if (localOnly()) return;
  try {
    await pushBranding(patch);
  } catch {
    sdk().ui.toast('Saved here, but the online receipt could not be updated - try again when online.', { kind: 'warning' });
  }
}

/** The links as the business profile has them, for the summary under the switches. */
const profileLinks = computed(() => receiptFooterLinks({ ...EMPTY_RECEIPT_SOCIALS, ...sdk().account()?.profile.links }));

/** Account-level, so saved on the server rather than per device (on this phone only: on the phone). */
async function saveSocials(): Promise<void> {
  error.value = null;
  try {
    Object.assign(socials, await pushReceiptToggles({ showOnPrint: socials.showOnPrint, showEvents: socials.showEvents }));
    socialsSaved.value = true;
    setTimeout(() => (socialsSaved.value = false), 2500);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not save those links.';
  }
}

async function save(): Promise<void> {
  error.value = null;
  try {
    // Anything equal to the profile is dropped, so the receipt keeps following the profile.
    const same = (mine: string, theirs: string | undefined): string => (mine.trim() === (theirs ?? '').trim() ? '' : mine);
    const differs = Object.fromEntries(ARTIST_FIELDS.map((k) => [k, same(artist[k], profile?.[k])])) as Pick<ArtistInfo, (typeof ARTIST_FIELDS)[number]>;
    const clean: ArtistInfo = { ...artist, ...differs, vatNumber: same(artist.vatNumber, profile?.vatId), vatNumbers: artist.vatNumbers.filter((v) => v.country.trim() && v.vatNumber.trim()) };
    await setSetting(RECEIPT_KEYS.artist, JSON.parse(JSON.stringify(clean)));
    await setSetting(RECEIPT_KEYS.footerText, footerText.value);
    await setSetting(RECEIPT_KEYS.autoPrint, autoPrint.value);
    await setSetting(RECEIPT_KEYS.printQr, printQr.value);
    await setSetting(RECEIPT_KEYS.compactPrint, compactPrint.value);
    await setSetting(RECEIPT_KEYS.fields, { ...fields });
    await shareBranding({ footer: footerText.value });
    saved.value = true;
    setTimeout(() => (saved.value = false), 2500);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not save those settings.';
  }
}

// ── Live preview: a sample sale, VAT resolved against a chosen country ──────
const previewCountry = ref('');
const currency = computed(() => sdk().account()?.profile.defaultCurrency ?? 'CHF');
const sampleTx = computed<Transaction>(() => ({
  id: 'PREVIEW000A1B2C3',
  eventId: 'preview',
  deviceId: 'preview',
  timestamp: Date.now(),
  method: 'card',
  currency: currency.value,
  total: 47,
  items: [
    { pid: 'p1', vid: null, title: 'Enamel pin - Dragon', qty: 2, unitPrice: 12, lineTotal: 24 },
    { pid: 'p2', vid: 'v1', title: 'Art print A4', variantLabel: 'Forest', qty: 1, unitPrice: 25, lineTotal: 25 },
  ],
  discounts: [{ name: 'Bundle deal', amount: 2 }],
  payments: [{ kind: 'card', amount: 47, provider: 'card', cardBrand: 'VISA', authCode: '004215', txRef: '304512780093' }],
}));
const previewLines = computed<ReceiptLine[]>(() =>
  buildReceiptLines(sampleTx.value, previewCountry.value ? `Convention · ${previewCountry.value}` : 'Sample Convention', { artist: withProfileFallback({ ...artist }), logoB64: sizedLogoB64.value, footerText: footerText.value, qrB64: printQr.value ? sampleQrB64.value : undefined, fields: { ...fields } }, previewCountry.value || undefined),
);
</script>

<template>
  <section class="receipts">
    <h2>Receipts</h2>
    <p class="hint">What a printed receipt says. Blank fields follow your Business profile.</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <div class="cols">
      <form class="form" @submit.prevent="save">
        <p class="hint">
          The name, address, contact and VAT number come from your Business profile (greyed out below).
          Type in a field only when the receipt must differ. Untick "print" to leave an optional field off the receipt:
          by default receipts carry only what the law asks for - name, address and VAT number - not your phone or email.
          A sole trader in Germany must show their own name, so keep "Full name" on if the company name is a trade name.
          <router-link :to="{ name: 'settings', query: { panel: 'core.profile' } }">Edit Business profile</router-link>
        </p>
        <div class="grid">
          <label><span>Company / artist name</span><input v-model="artist.companyName" type="text" :placeholder="profile?.companyName" /></label>
          <div class="field"><span class="head">Full name <label class="print"><input v-model="fields.fullName" type="checkbox" /> print</label></span><input v-model="artist.fullName" type="text" :placeholder="profile?.fullName" aria-label="Full name" /></div>
          <label><span>Street</span><input v-model="artist.street" type="text" autocomplete="address-line1" :placeholder="profile?.street" /></label>
          <label><span>Building, unit, apt</span><input v-model="artist.street2" type="text" autocomplete="address-line2" :placeholder="profile?.street2" /></label>
          <label><span>Postcode + city</span><input v-model="artist.postCodeCity" type="text" :placeholder="profile?.postCodeCity" /></label>
          <div class="field"><span class="head">Country <label class="print"><input v-model="fields.country" type="checkbox" /> print</label></span><CountryPicker v-model="artist.countryOfOrigin" store="name" :placeholder="profile?.countryOfOrigin || undefined" /></div>
          <div class="field"><span class="head">Phone <label class="print"><input v-model="fields.phone" type="checkbox" /> print</label></span><input v-model="artist.phone" type="tel" :placeholder="profile?.phone" aria-label="Phone" /></div>
          <div class="field"><span class="head">Email <label class="print"><input v-model="fields.email" type="checkbox" /> print</label></span><input v-model="artist.email" type="email" :placeholder="profile?.email" aria-label="Email" /></div>
          <div class="field"><span class="head">Default VAT / UID number <label class="print"><input v-model="fields.vatNumber" type="checkbox" /> print</label></span><input v-model="artist.vatNumber" type="text" :placeholder="profile?.vatId || 'CHE-123.456.789 MWST'" aria-label="Default VAT / UID number" /></div>
        </div>

        <fieldset>
          <legend>VAT numbers per country</legend>
          <p class="hint">Selling abroad under a local registration? The receipt uses the number matching the event's country; otherwise the default above.</p>
          <div v-for="(v, i) in artist.vatNumbers" :key="i" class="vatrow">
            <CountryPicker v-model="v.country" store="name" placeholder="Country" />
            <input v-model="v.vatNumber" type="text" placeholder="VAT number" aria-label="VAT number" />
            <button type="button" class="quiet" aria-label="Remove" @click="artist.vatNumbers.splice(i, 1)">×</button>
          </div>
          <button type="button" class="quiet add" @click="artist.vatNumbers.push({ country: '', vatNumber: '' })">+ Add country</button>
        </fieldset>

        <label><span>Footer text</span><textarea v-model="footerText" rows="2" placeholder="Thanks for visiting! No returns on prints."></textarea></label>
        <label class="inline"><input v-model="autoPrint" type="checkbox" /><span>Print automatically after each sale</span></label>
        <label class="inline"><input v-model="printQr" type="checkbox" :disabled="localOnly()" /><span>Print a QR code for the customer's online receipt<template v-if="localOnly()"> - {{ NEEDS_SYNC_ACCOUNT.toLowerCase() }}: an online receipt lives on a server</template></span></label>
        <label class="inline"><input v-model="compactPrint" type="checkbox" /><span>Compact printing on the Carbon - rows close together, shorter receipts. Switch off if text prints faint.</span></label>
        <p class="hint">{{ localOnly() ? 'The footer text and logo are kept on this phone and printed on its receipts.' : 'The footer text and logo also appear on the online receipt and customer displays.' }}</p>
        <button type="submit" class="primary">Save</button>
        <p v-if="saved" class="ok" role="status">Saved.</p>

        <fieldset>
          <legend>Webstore and socials</legend>
          <p class="hint">
            Your webstore and social links are part of the Business profile, so they are entered once.
            <router-link :to="{ name: 'settings', query: { panel: 'core.profile' } }">Edit Business profile</router-link>
          </p>
          <ul v-if="profileLinks.length" class="links">
            <li v-for="l in profileLinks" :key="l.label"><strong>{{ l.label }}</strong> {{ l.url }}</li>
          </ul>
          <p v-else class="hint">No links yet. They appear under the online receipt once you add some.</p>
          <label v-if="!localOnly()" class="inline"><input v-model="socials.showEvents" type="checkbox" /><span>List my next 3 public events on the online receipt (needs the published Public events page)</span></label>
          <label class="inline"><input v-model="socials.showOnPrint" type="checkbox" /><span>Also print the links as text on the paper receipt</span></label>
          <button type="button" class="primary" @click="saveSocials">Save</button>
          <p v-if="socialsSaved" class="ok" role="status">Saved.</p>
        </fieldset>

        <h3>Logo</h3>
        <p class="hint">Printed at the top of the receipt. Scaled to {{ LOGO_MAX_PX }}px wide and flattened onto white for the printer, which has no transparency.</p>
        <div class="logo">
          <img v-if="logoB64" :src="`data:image/png;base64,${logoB64}`" alt="Current receipt logo" />
          <div class="logo-actions">
            <input type="file" accept="image/*" aria-label="Choose a logo" @change="chooseLogo" />
            <button v-if="logoB64" type="button" class="quiet danger" @click="clearLogo">Remove</button>
          </div>
        </div>
        <label class="size">
          <span>Logo size, on paper and on the after-sale screen</span>
          <select v-model="logoSize" @change="setSetting(RECEIPT_KEYS.logoSize, logoSize)">
            <option v-for="s in LOGO_SIZES" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </label>
        <p class="hint">A black logo on a transparent background shows white on a dark screen, so it stays visible.</p>
      </form>

      <aside class="preview">
        <h3>Preview</h3>
        <label><span>Event country (for the VAT line)</span><CountryPicker v-model="previewCountry" store="name" placeholder="Any" /></label>
        <ReceiptPreview :lines="previewLines" />
      </aside>
    </div>
  </section>
</template>

<style scoped>
.receipts { display: flex; flex-direction: column; gap: .75rem; max-width: 64rem; }
h2 { margin: 0; font-size: 1.05rem; }
h3 { margin: .75rem 0 0; font-size: .95rem; }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .85rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; }
.ok { color: var(--zfy-accent-ink, #0a5a4a); margin: 0; font-size: .875rem; }
.cols { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 1rem; align-items: start; }
.form { display: flex; flex-direction: column; gap: .7rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; padding: 1rem; background: var(--zfy-surface, #fff); align-items: flex-start; min-width: 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: .7rem; width: 100%; }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; width: 100%; }
label.inline { flex-direction: row; align-items: center; gap: .4rem; }
.field { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; width: 100%; }
.field .head { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
label.print { flex-direction: row; align-items: center; gap: .25rem; width: auto; font-size: .75rem; color: var(--zfy-muted, #5a6472); }
fieldset { width: 100%; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .6rem .8rem; display: flex; flex-direction: column; gap: .5rem; }
legend { font-size: .8rem; font-weight: 600; padding: 0 .3rem; }
.links { margin: 0; padding-left: 1.1rem; font-size: .85rem; overflow-wrap: anywhere; }
.vatrow { display: grid; grid-template-columns: 1fr 1fr auto; gap: .4rem; align-items: center; }
.vatrow .quiet { min-height: 1.9rem; padding: 0 .5rem; }
.add { align-self: flex-start; color: var(--zfy-accent-ink, #0a5a4a); font-size: .8rem; min-height: 1.6rem; padding: 0 .3rem; }
.logo { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; }
.logo img { max-width: 12rem; max-height: 6rem; background: #fff; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 6px; padding: .25rem; }
.logo-actions { display: flex; align-items: center; gap: .5rem; }
.size { max-width: 20rem; }
.preview { display: flex; flex-direction: column; gap: .5rem; position: sticky; top: 1rem; }
.preview h3 { margin: 0; }
.preview label { width: 20rem; max-width: 100%; }
@media (max-width: 900px) { .cols { grid-template-columns: 1fr; } .preview { position: static; } }
</style>
