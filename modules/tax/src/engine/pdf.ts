// Type-only: the libraries themselves load on first use - see host-libs.ts.
import type { jsPDF } from 'jspdf';
import { vatRateFor } from './clusters';
import { loadPdfLibs } from './host-libs';
import { monthKey, round2, type Cluster, type Txn } from './types';
import { sdk } from '../runtime';
import { domesticVat } from '../state';

/**
 * The revenue and fees reports, as PDFs: one per cluster, and one per month
 * across every cluster in it. Attached to the Lexware voucher as evidence and
 * downloadable on their own. Ported from ZollTax; the layout is the one the
 * bookkeeper already knows.
 *
 * Without the paid Lexware plan the PDF is uploaded by hand and Lexware reads
 * it like any voucher. So each report opens with a plain voucher block in
 * German - who issued it and to whom, number, date, period, net, VAT, total,
 * black on white - and every amount and date is written the German way
 * (1.234,56 and 31.12.2026). The other party is the report's own name
 * ("Revenue - <event>"): that is what Lexware files the voucher under, and
 * which side we stand on tells it income from expense.
 *
 * Building one is async: the PDF libraries are fetched the first time a report
 * is asked for, so callers show a busy state and catch a HostLibraryError.
 */

type RGB = [number, number, number];
const C_DARK: RGB = [28, 28, 33];
const C_WHITE: RGB = [255, 255, 255];
const C_BLUE: RGB = [50, 90, 190];
const C_RULE: RGB = [215, 215, 222];
const C_MUTED: RGB = [130, 130, 145];
const C_ALT: RGB = [249, 249, 251];
const C_CASH: RGB = [120, 80, 200];
const MW = 210;
const MG = 18;
const CW = MW - MG * 2;

const n2 = (n: number): string => n.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const eur = (n: number): string => n2(n) + ' EUR';
const fmtDate = (ms: number): string => new Date(ms).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
const fmtDateTime = (ms: number): string => {
  const d = new Date(ms);
  return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' }) + ' ' + d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
};
const safe = (s: string): string => s.replace(/[^a-zA-Z0-9_-]/g, '_');
const range = (c: Cluster): string => fmtDate(c.start) + (fmtDate(c.start) !== fmtDate(c.end) ? ' - ' + fmtDate(c.end) : '');

/**
 * The voucher block's lines: what a bookkeeping program looks for on a
 * voucher, under the words German invoices use. `grossByRate` is the gross
 * amount at each VAT rate; net and VAT are only stated for a rate above 0.
 */
export function voucherLines(v: { income: boolean; number: string; date: number; start: number; end: number; grossByRate: Map<number, number> }): [label: string, value: string][] {
  const out: [string, string][] = [
    ['Belegart', v.income ? 'Einnahme' : 'Ausgabe'],
    ['Rechnungsnummer', v.number],
    ['Rechnungsdatum', fmtDate(v.date)],
    ['Leistungszeitraum', fmtDate(v.start) === fmtDate(v.end) ? fmtDate(v.start) : `${fmtDate(v.start)} - ${fmtDate(v.end)}`],
  ];
  const groups = [...v.grossByRate].filter(([, gross]) => gross).sort(([a], [b]) => b - a);
  const taxed = groups.some(([rate]) => rate > 0);
  for (const [rate, gross] of groups) {
    if (rate > 0) {
      const net = round2(gross / (1 + rate / 100));
      out.push([`Nettobetrag ${rate} %`, eur(net)], [`Umsatzsteuer ${rate} %`, eur(round2(gross - net))]);
    } else if (taxed) out.push(['Ohne Umsatzsteuer', eur(gross)]);
  }
  // Income carries a plus sign on its total, so the direction of the money is on the page as well as in the words.
  out.push(['Gesamtbetrag', (v.income ? '+' : '') + eur(round2(groups.reduce((s, [, gross]) => s + gross, 0)))]);
  return out;
}

/** The VAT rate a cluster's revenue is booked at: the home rate for a German event, none otherwise - as the Lexware booking has it. */
const rateOf = (c: Cluster): number => (c.isOnlineCluster ? 0 : vatRateFor(c.country || c.matchedEvent?.country || '', domesticVat.value));

/**
 * Draws the voucher block - issuer and recipient on the left, the figures on
 * the right - and returns the y below it. For income we are the issuer and
 * `name` the recipient; for an expense it is the other way round.
 */
function voucherBlock(doc: jsPDF, y: number, name: string, income: boolean, lines: [string, string][]): number {
  const a = sdk().account()?.profile.artist;
  // Lexware books an upload as income only when the issuer's name, VAT id or IBAN matches the company it knows,
  // so the id stands alone under the one label it has: a VAT id starts with the country's letters, a tax number does not.
  const id = (a?.vatId ?? '').replace(/\s+/g, '');
  const taxId = id ? (/^[A-Za-z]{2}/.test(id) ? `USt-IdNr.: ${id.toUpperCase()}` : `Steuernummer: ${a!.vatId}`) : '';
  const me = [a?.companyName || a?.fullName, a?.street, a?.postCodeCity, taxId].filter(Boolean) as string[];
  doc.setProperties({ title: name });
  doc.setFontSize(9).setTextColor(0, 0, 0);
  let ly = y;
  for (const [label, party] of [['Aussteller', income ? me : [name]], ['Empfänger', income ? [name] : me]] as [string, string[]][]) {
    doc.setFont('helvetica', 'bold').text(label + ':', MG, ly);
    doc.setFont('helvetica', 'normal');
    party.forEach((line, i) => doc.text(line, MG, ly + (i + 1) * 4.6));
    ly += (party.length + 1) * 4.6 + 2;
  }
  lines.forEach(([label, value], i) => {
    if (i === lines.length - 1) doc.setFont('helvetica', 'bold');
    doc.text(label + ':', 108, y + i * 4.6);
    doc.text(value, MW - MG, y + i * 4.6, { align: 'right' });
  });
  return Math.max(ly, y + lines.length * 4.6) + 4;
}

/** The coloured band: what the report is and of what. Number, dates and totals are in the voucher block below it, once. */
function header(doc: jsPDF, accent: RGB, title: string, sub: string): void {
  doc.setFillColor(...C_DARK);
  doc.rect(0, 0, MW, 24, 'F');
  doc.setFillColor(...accent);
  doc.rect(0, 0, 4, 24, 'F');
  doc.setFont('helvetica', 'bold').setFontSize(15).setTextColor(...C_WHITE);
  doc.text(title, MG, 12);
  doc.setFont('helvetica', 'normal').setFontSize(8).setTextColor(175, 175, 195);
  doc.text(sub, MG, 18.5);
}

function box(doc: jsPDF, x: number, y: number, w: number, label: string, value: string, sub: string, col: RGB): void {
  doc.setDrawColor(...C_RULE).setFillColor(250, 250, 252);
  doc.roundedRect(x, y, w, 24, 2, 2, 'FD');
  doc.setFont('helvetica', 'normal').setFontSize(6.5).setTextColor(...C_MUTED);
  doc.text(label.toUpperCase(), x + 4, y + 7);
  doc.setFont('helvetica', 'bold').setFontSize(11.5).setTextColor(...col);
  doc.text(value, x + 4, y + 16);
  if (sub) {
    doc.setFont('helvetica', 'normal').setFontSize(6.5).setTextColor(...C_MUTED);
    doc.text(sub, x + 4, y + 21);
  }
}

function sectionTitle(doc: jsPDF, y: number, text: string): number {
  doc.setFont('helvetica', 'bold').setFontSize(7.5).setTextColor(...C_MUTED);
  doc.text(text, MG, y);
  doc.setDrawColor(...C_RULE).line(MG, y + 2, MW - MG, y + 2);
  return y + 8;
}

function totalBar(doc: jsPDF, accent: RGB, label: string, value: string): void {
  const fy = ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 200) + 5;
  if (fy >= 268) return;
  doc.setFillColor(...C_DARK).rect(MG, fy, CW, 11, 'F');
  doc.setFillColor(...accent).rect(MG, fy, 3, 11, 'F');
  doc.setFont('helvetica', 'bold').setFontSize(9).setTextColor(...C_WHITE);
  doc.text(label, MG + 7, fy + 7.5);
  doc.text(value, MW - MG - 3, fy + 7.5, { align: 'right' });
}

function footer(doc: jsPDF, left: string): () => void {
  return () => {
    const pg = doc.getCurrentPageInfo().pageNumber;
    doc.setFont('helvetica', 'normal').setFontSize(7).setTextColor(...C_MUTED);
    doc.setDrawColor(...C_RULE).line(MG, 286, MW - MG, 286);
    doc.text(left, MG, 290);
    doc.text('p. ' + pg, MW - MG, 290, { align: 'right' });
  };
}

export type ReportMode = 'payments' | 'fees';
export interface PdfFile {
  bytes: Uint8Array;
  filename: string;
}

/** A cluster's report. Returns the PDF bytes and its file name. */
export async function clusterPdf(c: Cluster, mode: ReportMode): Promise<PdfFile> {
  const { jsPDF, autoTable } = await loadPdfLibs();
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const isPay = mode === 'payments';
  const accent: RGB = isPay ? [34, 139, 87] : [185, 55, 53];
  const txns: Txn[] = [...(isPay ? c.payments : c.fees)].sort((a, b) => a.at - b.at);
  const docId = `${c.clusterID}_${isPay ? 'P' : 'F'}`;
  const dateRange = range(c);
  const displayName = c.customName || dateRange;

  // The card reader's name stays off a revenue report: Lexware took "SumUp Solo" for the supplier and booked an expense.
  // On a fees report it belongs - the reader's company is who charged them.
  header(doc, accent, isPay ? 'PAYMENTS REPORT' : 'FEES REPORT', isPay ? `Revenue - ${displayName}` : `${displayName} | ${c.device}`);

  const cash = c.cashAmount || 0;
  const grandTotal = c.totalPay + cash;
  const y = voucherBlock(
    doc,
    33,
    `${isPay ? 'Revenue' : 'Fees'} - ${displayName}`,
    isPay,
    voucherLines({ income: isPay, number: docId, date: c.end, start: c.start, end: c.end, grossByRate: new Map([[isPay ? rateOf(c) : 0, isPay ? grandTotal : c.totalFee]]) }),
  );
  const bW = (CW - 8) / 3;
  if (isPay) {
    const avg = txns.length ? c.totalPay / txns.length : 0;
    const hi = txns.length ? Math.max(...txns.map((t) => t.amount)) : 0;
    if (cash) {
      box(doc, MG, y, bW, 'Card Revenue', eur(c.totalPay), `${txns.length} transactions`, accent);
      box(doc, MG + bW + 4, y, bW, 'Cash Sales', eur(cash), c.cashNote || 'manual entry', C_CASH);
      box(doc, MG + (bW + 4) * 2, y, bW, 'Total Revenue', eur(grandTotal), 'card + cash', accent);
    } else {
      box(doc, MG, y, bW, 'Total Revenue', eur(c.totalPay), `${txns.length} transactions`, accent);
      box(doc, MG + bW + 4, y, bW, 'Average', eur(avg), '', C_DARK);
      box(doc, MG + (bW + 4) * 2, y, bW, 'Highest', eur(hi), '', C_DARK);
    }
  } else {
    const rate = grandTotal > 0 ? ((c.totalFee / grandTotal) * 100).toFixed(2) + '%' : '0.00%';
    box(doc, MG, y, bW, 'Total Fees', eur(c.totalFee), `${txns.length} entries`, accent);
    box(doc, MG + bW + 4, y, bW, 'Fee Rate', rate, 'of total revenue', C_DARK);
    box(doc, MG + (bW + 4) * 2, y, bW, 'Net Revenue', eur(grandTotal - c.totalFee), 'after fees', C_BLUE);
  }

  const tableY = sectionTitle(doc, y + 32, 'TRANSACTION DETAIL');
  const columns = isPay
    ? [{ header: 'Date & Time', dataKey: 'dt' }, { header: 'Card', dataKey: 'card' }, { header: 'Reference', dataKey: 'ref' }, { header: 'Amount (EUR)', dataKey: 'amt' }]
    : [{ header: 'Date & Time', dataKey: 'dt' }, { header: 'Reference', dataKey: 'ref' }, { header: 'Description', dataKey: 'desc' }, { header: 'Fee (EUR)', dataKey: 'amt' }];
  const body = txns.map((t) => ({ dt: fmtDateTime(t.at), card: t.card || '-', ref: t.ref ? t.ref.slice(0, 22) : '-', desc: t.desc ? t.desc.slice(0, 50) : '-', amt: n2(Math.abs(t.amount)) }));
  if (isPay && cash) body.push({ dt: c.cashNote ? `Cash - ${c.cashNote}` : 'Cash sales', card: 'Cash', ref: 'Manual entry', desc: '-', amt: n2(cash) });

  autoTable(doc, {
    startY: tableY,
    columns,
    body,
    margin: { left: MG, right: MG },
    styles: { font: 'helvetica', fontSize: 8, cellPadding: { top: 3.5, bottom: 3.5, left: 4, right: 4 }, textColor: C_DARK, lineColor: C_RULE, lineWidth: 0.18, overflow: 'ellipsize' },
    headStyles: { fillColor: C_DARK, textColor: C_WHITE, fontStyle: 'bold', fontSize: 7.5 },
    alternateRowStyles: { fillColor: C_ALT },
    columnStyles: { amt: { halign: 'right', fontStyle: 'bold', textColor: accent } },
    didParseCell: (data) => {
      if (isPay && cash && data.row.index === body.length - 1) {
        data.cell.styles.fillColor = [245, 240, 255];
        data.cell.styles.textColor = [100, 60, 180];
        data.cell.styles.fontStyle = 'bold';
      }
    },
    didDrawPage: footer(doc, isPay ? `${docId}  |  ${dateRange}` : `${docId}  |  ${c.device}  |  ${dateRange}`),
  });

  totalBar(doc, accent, isPay ? 'TOTAL PAYMENTS' : 'TOTAL FEES', isPay ? '+' + eur(grandTotal) : eur(c.totalFee));
  return { bytes: new Uint8Array(doc.output('arraybuffer')), filename: `${safe(docId)}.pdf` };
}

/** A month's report across its clusters. */
export async function monthPdf(key: string, all: Cluster[], mode: ReportMode): Promise<PdfFile | null> {
  const clusters = all.filter((c) => monthKey(c.start) === key);
  if (!clusters.length) return null;
  const { jsPDF, autoTable } = await loadPdfLibs();
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const isPay = mode === 'payments';
  const accent: RGB = isPay ? [34, 139, 87] : [185, 55, 53];
  const docId = `PN_${key}_${isPay ? 'P' : 'F'}`;
  const [yr, mo] = key.split('_') as [string, string];
  const monthLabel = new Date(+yr, +mo - 1, 1).toLocaleDateString('de-DE', { month: 'long', year: 'numeric' }).toUpperCase();

  const totalPay = clusters.reduce((s, c) => s + c.totalPay, 0);
  const totalCash = clusters.reduce((s, c) => s + (c.cashAmount || 0), 0);
  const totalFee = clusters.reduce((s, c) => s + c.totalFee, 0);
  const allTxns = clusters.flatMap((c) => (isPay ? c.payments : c.fees)).sort((a, b) => a.at - b.at);

  header(doc, accent, `${isPay ? 'PAYMENTS' : 'FEES'} - ${monthLabel}`, `${clusters.length} cluster${clusters.length !== 1 ? 's' : ''}  |  ${allTxns.length} transactions`);

  const grossByRate = new Map<number, number>();
  for (const c of clusters) {
    const rate = isPay ? rateOf(c) : 0;
    grossByRate.set(rate, round2((grossByRate.get(rate) ?? 0) + (isPay ? c.totalPay + (c.cashAmount || 0) : c.totalFee)));
  }
  const monthStart = new Date(+yr, +mo - 1, 1).getTime();
  const monthEnd = new Date(+yr, +mo, 0).getTime();
  let y = voucherBlock(
    doc,
    33,
    `${isPay ? 'Revenue' : 'Fees'} - ${new Date(+yr, +mo - 1, 1).toLocaleDateString('de-DE', { month: 'long', year: 'numeric' })}`,
    isPay,
    voucherLines({ income: isPay, number: docId, date: monthEnd, start: monthStart, end: monthEnd, grossByRate }),
  );
  const bW = (CW - 8) / 3;
  if (isPay) {
    const avg = allTxns.length ? totalPay / allTxns.length : 0;
    const hi = allTxns.length ? Math.max(...allTxns.map((t) => t.amount)) : 0;
    if (totalCash) {
      box(doc, MG, y, bW, 'Card Revenue', eur(totalPay), `${allTxns.length} transactions`, accent);
      box(doc, MG + bW + 4, y, bW, 'Cash Sales', eur(totalCash), 'manual entries', C_CASH);
      box(doc, MG + (bW + 4) * 2, y, bW, 'Total Revenue', eur(totalPay + totalCash), 'card + cash', accent);
    } else {
      box(doc, MG, y, bW, 'Total Revenue', eur(totalPay), `${allTxns.length} transactions`, accent);
      box(doc, MG + bW + 4, y, bW, 'Average', eur(avg), 'per transaction', C_DARK);
      box(doc, MG + (bW + 4) * 2, y, bW, 'Highest', eur(hi), 'single transaction', C_DARK);
    }
  } else {
    const grand = totalPay + totalCash;
    const rate = grand > 0 ? ((totalFee / grand) * 100).toFixed(2) + '%' : '0.00%';
    box(doc, MG, y, bW, 'Total Fees', eur(totalFee), `${allTxns.length} entries`, accent);
    box(doc, MG + bW + 4, y, bW, 'Fee Rate', rate, 'of total revenue', C_DARK);
    box(doc, MG + (bW + 4) * 2, y, bW, 'Net Revenue', eur(grand - totalFee), 'after fees', C_BLUE);
  }
  y = sectionTitle(doc, y + 32, 'CLUSTER BREAKDOWN') - 1;

  for (const c of [...clusters].sort((a, b) => a.start - b.start)) {
    const cTxns = isPay ? c.payments : c.fees;
    const cTotal = isPay ? c.totalPay : c.totalFee;
    const dr = c.isOnlineCluster ? 'Online orders' : range(c);
    const label = c.customName ? `${c.clusterID}  ${c.customName}` : c.clusterID;
    doc.setFillColor(246, 246, 250).rect(MG, y, CW, 13, 'F');
    doc.setDrawColor(...C_RULE).rect(MG, y, CW, 13, 'D');
    doc.setFont('helvetica', 'bold').setFontSize(7.5).setTextColor(...C_DARK);
    doc.text(label, MG + 4, y + 5.5);
    doc.setFont('helvetica', 'normal').setFontSize(6.5).setTextColor(...C_MUTED);
    doc.text(dr + (c.isOnlineCluster ? '' : '  |  ' + c.device), MG + 4, y + 10.5);
    doc.setFont('helvetica', 'bold').setFontSize(8).setTextColor(...accent);
    doc.text(`${eur(cTotal)}  (${cTxns.length})`, MW - MG - 3, y + 8, { align: 'right' });
    y += 13;
  }
  y = sectionTitle(doc, y + 6, 'FULL TRANSACTION DETAIL');

  const clusterOf = new Map<string, Cluster>();
  for (const c of clusters) for (const t of isPay ? c.payments : c.fees) clusterOf.set(t.id, c);
  const columns = isPay
    ? [{ header: 'Date & Time', dataKey: 'dt' }, { header: 'Cluster', dataKey: 'cid' }, { header: 'Device', dataKey: 'dev' }, { header: 'Card', dataKey: 'card' }, { header: 'Amount (EUR)', dataKey: 'amt' }]
    : [{ header: 'Date & Time', dataKey: 'dt' }, { header: 'Cluster', dataKey: 'cid' }, { header: 'Reference', dataKey: 'ref' }, { header: 'Fee (EUR)', dataKey: 'amt' }];
  const body = allTxns.map((t) => {
    const cc = clusterOf.get(t.id);
    return { dt: fmtDateTime(t.at), cid: cc?.clusterID ?? '-', dev: cc ? cc.device.split(' + ')[0]! : '-', card: t.card || '-', ref: t.ref ? t.ref.slice(0, 18) : '-', amt: n2(Math.abs(t.amount)) };
  });
  const cashRows = new Set<number>();
  if (isPay) {
    for (const c of [...clusters].sort((a, b) => a.start - b.start)) {
      if (!c.cashAmount) continue;
      body.push({ dt: c.cashNote ? `Cash - ${c.cashNote}` : 'Cash sales', cid: c.clusterID, dev: 'Cash', card: 'Cash', ref: 'Manual entry', amt: n2(c.cashAmount) });
      cashRows.add(body.length - 1);
    }
  }

  autoTable(doc, {
    startY: y,
    columns,
    body,
    margin: { left: MG, right: MG },
    styles: { font: 'helvetica', fontSize: 7.5, cellPadding: { top: 3, bottom: 3, left: 3, right: 3 }, textColor: C_DARK, lineColor: C_RULE, lineWidth: 0.15, overflow: 'ellipsize' },
    headStyles: { fillColor: C_DARK, textColor: C_WHITE, fontStyle: 'bold', fontSize: 7 },
    alternateRowStyles: { fillColor: C_ALT },
    columnStyles: { amt: { halign: 'right', fontStyle: 'bold', textColor: accent } },
    didParseCell: (data) => {
      if (cashRows.has(data.row.index)) {
        data.cell.styles.fillColor = [245, 240, 255];
        data.cell.styles.textColor = [100, 60, 180];
        data.cell.styles.fontStyle = 'bold';
      }
    },
    didDrawPage: footer(doc, `${docId}  |  ${monthLabel}`),
  });

  totalBar(doc, accent, `${isPay ? 'TOTAL PAYMENTS' : 'TOTAL FEES'} FOR ${monthLabel}`, isPay ? '+' + eur(totalPay + totalCash) : eur(totalFee));
  return { bytes: new Uint8Array(doc.output('arraybuffer')), filename: `${safe(docId)}.pdf` };
}

export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function download(bytes: Uint8Array, filename: string): void {
  void sdk().ui.saveFile(filename, new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }), 'application/pdf');
}
