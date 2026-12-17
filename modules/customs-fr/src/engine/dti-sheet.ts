/**
 * DTI filing sheet.
 *
 * DTI is the web entry mode of DELTA IE, French customs' export and import
 * system since November 2025 (it replaced DELTA G), at douane.gouv.fr. This
 * module has never filed through it - no verified screen-by-screen mapping
 * exists. What IS stable and public is the content of the standard EU export
 * declaration (the SAD boxes) DELTA IE asks for under its own data element
 * names, so the sheet keeps the box numbers as a cross-reference.
 *
 * `buildDtiSheetData` produces the values once; the app renders it inline on
 * the documents page, and `buildDtiSheetHtml` turns the same data into a
 * printable copy. Sources for the codes: docs/france-customs.md.
 */
import { calcFrProduct, countryToCode, esc, fmtWeightKg } from './calc';
import type { CustomsFrState } from './model';

export interface FilingBox {
  no: string;
  label: string;
  lines: string[];
  /** Required parts of this box that have no value yet, by name - shown in red next to what is there. */
  missing: string[];
}

export interface FilingGoodsRow {
  no: number;
  title: string;
  tariffNo: string;
  origin: string;
  grossKg: number;
  netKg: number;
  value: number | null;
}

export interface FilingSheetData {
  event: string;
  today: string;
  currency: string;
  boxes: FilingBox[];
  goods: FilingGoodsRow[];
  totals: { weightKg: number; value: number };
  procedureNote: string;
  massNote: string;
}

export function buildDtiSheetData(state: CustomsFrState, now: Date = new Date()): FilingSheetData {
  const m = state.meta;
  const d = state.declarant;
  const cur = m.currency || 'EUR';
  const today = now.toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
  // Same fix as proforma.ts: p.amount is the flat/non-variant field, a
  // variant product's real quantity only shows up through
  // calcFrProduct(p).amount, which sums p.variants[].amount.
  const products = state.products.filter((p) => !p.unlisted && calcFrProduct(p).amount > 0);

  let totWeightKg = 0,
    totValue = 0;
  const goods: FilingGoodsRow[] = products.map((p, i) => {
    const c = calcFrProduct(p);
    totWeightKg += c.totalWeightKg;
    totValue += c.totalValue ?? 0;
    return {
      no: i + 1,
      title: p.material?.trim() ? `${p.title || ''} - ${p.material}` : p.title || '',
      tariffNo: p.tariffNo || '-',
      origin: isoCode(p.originCountry || d.countryOfOrigin),
      grossKg: c.totalWeightKg,
      netKg: c.totalWeightKg,
      value: c.totalValue,
    };
  });

  const name = d.companyName || d.fullName || '';
  const box = (no: string, label: string, parts: [string, string | undefined][], lines?: string[]): FilingBox => ({
    no,
    label,
    lines: lines ?? parts.map(([, v]) => v ?? '').filter(Boolean),
    missing: parts.filter(([, v]) => !v).map(([what]) => what),
  });

  const boxes: FilingBox[] = [
    // Not a SAD box: DELTA IE's own first field (Identification), which also fixes the export office.
    box('DECO', 'Clearance relationship (relation de dédouanement)', [['DECO number', m.deco]]),
    box('1', 'Declaration type', [], ['EX A - export']),
    box('2', 'Exporter', [
      ['name', name],
      ['street', [d.street, d.street2].filter(Boolean).join(', ')],
      ['postcode and city', d.postCodeCity],
      ['country', d.countryOfOrigin],
      ['EORI', m.eori ? `EORI: ${m.eori}` : ''],
    ]),
    box('5', 'Total items', [], [String(products.length)]),
    box('6', 'Total packages', [], [String(m.totalPackages || 1)]),
    // Optional: your own reference. Left blank, the box just says so instead of reading as an error.
    box('7', 'Reference number', [], [m.referenceNumber || 'none (optional)']),
    // Own booth selling at the event - consignee is "self, care of the event" unless a separate importer is known.
    box('8', 'Consignee', [
      ['name', name],
      ['event', m.event ? `c/o ${m.event}` : ''],
      ['city', [m.eventLocation, isoCode(m.destinationCountry)].filter(Boolean).join(', ') || undefined],
    ]),
    box('9 / 14', 'Financially responsible party / Declarant', [], ['Same as box 2 - filing on own account, no separate representative']),
    box('15a', 'Country of export', [], ['FR']),
    box('17a', 'Country of destination', [['country', isoCode(m.destinationCountry)]]),
    box('18', 'Identity of transport at departure', [
      ['transport mode', m.transportMode],
      ['vehicle registration', m.vehicleReg],
    ]),
    box('21', 'Nationality of active means of transport', [['nationality', m.transportNationality?.toUpperCase()]]),
    box('22', 'Currency & total invoiced amount', [], [`${cur} ${Math.floor(totValue)}`]),
    box('25', 'Mode of transport at the border', [['transport mode', m.transportMode]]),
    box('29', 'Office of exit', [['office of exit', m.exitOffice]]),
    box('37', 'Procedure', [], ['2300 - temporary export, intended return']),
    box('44', 'Additional information', [], [
      `Temporary export of exhibition/sale goods for ${m.event || 'the event'}, ${[m.eventDateStart, m.eventDateEnd].filter(Boolean).join(' – ')}. Unsold goods to be re-imported.`,
    ]),
    box('54', 'Place, date, declarant', [
      ['place', m.placeOfDeclaration],
      ['date', today],
      ['declarant', d.fullName || d.companyName],
    ]),
  ];

  return {
    event: m.event || '',
    today,
    currency: cur,
    boxes,
    goods,
    totals: { weightKg: totWeightKg, value: totValue },
    procedureNote:
      'Box 37: 2300 is temporary export with intended return, the code the DGDDI instruction gives for exhibitions. The unsold goods come back under 6123 with additional code F22 (returned goods relief from duty and VAT; F01 would relieve duty only), citing this export\'s MRN as previous document type NMRN. F22 and whether the sold part needs any further act are not yet confirmed - ask your customs office\'s advisory cell (PAE) before filing.',
    massNote:
      'Net and gross mass are shown equal because this catalogue does not track packaging weight separately - adjust box 38 downward on the live form if your packaging adds meaningful weight. Box 33 commodity codes are whatever you entered under Products → Customs details; this module does not look them up or verify them.',
  };
}

export function buildDtiSheetHtml(state: CustomsFrState, now: Date = new Date()): string {
  const data = buildDtiSheetData(state, now);

  const CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 9pt; color: #000; padding: 15mm; }
  .watermark { text-align: center; font-size: 8pt; color: #a30; font-weight: bold; letter-spacing: 1px;
               border: 1.5px solid #a30; padding: 4px 10px; display: inline-block; margin-bottom: 6mm; text-transform: uppercase; }
  .doc-title { font-size: 16pt; font-weight: bold; text-transform: uppercase; margin-bottom: 1mm; }
  .doc-subtitle { font-size: 8pt; color: #555; margin-bottom: 6mm; line-height: 1.5; }
  table.boxes { width: 100%; border-collapse: collapse; font-size: 8.5pt; margin-bottom: 6mm; }
  table.boxes td { border: 1px solid #ccc; padding: 5px 7px; vertical-align: top; }
  table.boxes td.no { width: 2.4em; font-weight: bold; color: #666; background: #f3f3f3; text-align: center; }
  table.boxes td.label { width: 11em; color: #555; }
  table.goods { width: 100%; border-collapse: collapse; font-size: 8pt; margin-bottom: 6mm; }
  table.goods th { background: #222; color: #fff; padding: 4px 6px; text-align: left; font-size: 7.5pt; white-space: nowrap; }
  table.goods th.r { text-align: right; }
  table.goods td { border-bottom: 1px solid #ddd; padding: 4px 6px; }
  table.goods tr:nth-child(even) td { background: #f8f8f8; }
  table.goods tfoot td { background: #eee; font-weight: bold; border-top: 2px solid #555; padding: 5px 6px; }
  .r { text-align: right; }
  .notice { font-size: 7.5pt; color: #333; border-top: 1px solid #ccc; padding-top: 4mm; line-height: 1.6; }
  @media print { body { padding: 0; } @page { size: A4 portrait; margin: 15mm; } }`;

  const box = (b: FilingBox): string =>
    `<tr><td class="no">${esc(b.no)}</td><td class="label">${esc(b.label)}</td><td>${[
      ...b.lines.map(esc),
      ...(b.missing.length ? [`<em style="color:#c00;font-style:normal">missing: ${esc(b.missing.join(', '))}</em>`] : []),
    ].join('<br>')}</td></tr>`;

  const rows = data.goods
    .map(
      (g) => `<tr>
      <td class="r">${g.no}</td>
      <td>${esc(g.title)}</td>
      <td>${esc(g.tariffNo)}</td>
      <td>${esc(g.origin)}</td>
      <td class="r">${fmtWeightKg(g.grossKg)}</td>
      <td class="r">${fmtWeightKg(g.netKg)}</td>
      <td class="r">${g.value != null ? g.value : '-'}</td>
    </tr>`,
    )
    .join('');

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<title>DTI filing sheet - ${esc(data.event)}</title>
<style>${CSS}</style></head><body>
<div class="watermark">Filing reference &mdash; not verified against the live DTI screen</div>
<div class="doc-title">DTI filing sheet (DELTA IE)</div>
<div class="doc-subtitle">
  Box numbers are those of the standard EU export declaration (SAD). DELTA IE asks for the same data under its own
  field names - match each value to the field it describes on the live form.
</div>

<table class="boxes">
  ${data.boxes
    .slice(0, data.boxes.length - 1)
    .map(box)
    .join('')}
</table>

<table class="goods">
  <thead><tr>
    <th class="r">32 · Item</th>
    <th>31 · Description</th>
    <th>33 · Commodity code</th>
    <th>34a · Origin</th>
    <th class="r">35 · Gross mass</th>
    <th class="r">38 · Net mass</th>
    <th class="r">46 · Value (${esc(data.currency)})</th>
  </tr></thead>
  <tbody>${rows || '<tr><td colspan="7" style="text-align:center;padding:8px;color:#888">Nothing claimed for this event</td></tr>'}</tbody>
  <tfoot><tr>
    <td colspan="4" style="text-align:right">TOTALS</td>
    <td class="r">${fmtWeightKg(data.totals.weightKg)}</td>
    <td class="r">${fmtWeightKg(data.totals.weightKg)}</td>
    <td class="r">${Math.floor(data.totals.value)}</td>
  </tr></tfoot>
</table>

<table class="boxes">
  ${box(data.boxes[data.boxes.length - 1]!)}
</table>

<div class="notice">${esc(data.massNote)} ${esc(data.procedureNote)}</div>
</body></html>`;

  return html;
}

/** "Switzerland" or "ch" -> "CH": the declaration wants ISO codes, the catalogue holds names. */
function isoCode(country: string | undefined): string {
  return countryToCode(country) || (country ?? '').toUpperCase();
}
