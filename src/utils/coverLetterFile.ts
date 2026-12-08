// Cover letter file packaging, shared by the content script (auto-attach to an
// upload-only field) and the sidebar (Download button).
//
// The AI generates BODY paragraphs only (that's what goes into a text box).
// A file is read as a standalone document, so it gets wrapped into a full
// letter: name + contact header, salutation, body, sign-off.
//
// PDF is produced by a tiny hand-rolled writer rather than a library: one
// standard font (Helvetica, no embedding), real text operators, so the PDF is
// text-selectable and ATS parsers extract it cleanly. No dependency, ~2KB output.

import type { ResumeData } from '../types/resume';

export interface LetterHeader {
  name: string;
  contactLine: string; // "email · phone · city, state · linkedin"
}

export function buildLetterHeader(resume: Partial<ResumeData> | null | undefined): LetterHeader {
  const p: any = resume?.personal || {};
  const name = `${p.firstName || ''} ${p.lastName || ''}`.trim();
  const loc = typeof p.location === 'object' && p.location
    ? [p.location.city, p.location.state].filter(Boolean).join(', ')
    : (p.location || '');
  const linkedin = (resume?.onlinePresence?.linkedinUrl || '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
  const contactLine = [p.email, p.phone, loc, linkedin].filter(Boolean).join('  |  ');
  return { name, contactLine };
}

// Full letter as plain text: used for the .txt fallback and as the PDF source.
export function buildFullLetterText(body: string, header: LetterHeader, companyName: string): string {
  const parts: string[] = [];
  if (header.name) parts.push(header.name);
  if (header.contactLine) parts.push(header.contactLine);
  if (parts.length) parts.push('');
  parts.push(new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }));
  parts.push('');
  parts.push(companyName ? `Dear ${companyName} Hiring Team,` : 'Dear Hiring Team,');
  parts.push('');
  parts.push(body.trim());
  parts.push('');
  parts.push('Sincerely,');
  if (header.name) parts.push(header.name);
  return parts.join('\n');
}

export function coverLetterFilename(header: LetterHeader, companyName: string, ext: 'pdf' | 'txt'): string {
  const safe = (s: string) => s.replace(/[\\/:*?"<>|]+/g, '').trim();
  const bits = [header.name ? safe(header.name) : '', 'Cover Letter', companyName ? safe(companyName) : '']
    .filter(Boolean);
  return `${bits.join(' - ')}.${ext}`;
}

// ── Minimal PDF writer ─────────────────────────────────────────────────────────

// Helvetica advance widths (1/1000 em) for ASCII 32..126, from the standard AFM.
const HELV_WIDTHS = [
  278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278, // space ! " # $ % & ' ( ) * + , - . /
  556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556, // 0-9 : ; < = > ?
  1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778, // @ A-O
  667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,  // P-Z [ \ ] ^ _
  333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,  // ` a-o
  556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,      // p-z { | } ~
];

function charWidth(ch: string, bold: boolean): number {
  const c = ch.charCodeAt(0);
  const w = c >= 32 && c <= 126 ? HELV_WIDTHS[c - 32] : 556;
  return bold ? w * 1.06 : w; // Helvetica-Bold is slightly wider; close enough for wrapping
}

function textWidth(s: string, size: number, bold = false): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch, bold);
  return (w / 1000) * size;
}

// Standard fonts use WinAnsiEncoding: map typographic chars to safe equivalents
// and drop anything outside Latin-1 so the PDF never contains garbage glyphs.
function toWinAnsi(s: string): string {
  return s
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/…/g, '...')
    .replace(/[•·]/g, '-')
    .replace(/ /g, ' ')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '');
}

function escapePdfString(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapLine(line: string, maxWidth: number, size: number, bold: boolean): string[] {
  if (!line.trim()) return [''];
  const words = line.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (textWidth(next, size, bold) <= maxWidth || !cur) cur = next;
    else { out.push(cur); cur = w; }
  }
  if (cur) out.push(cur);
  return out;
}

// Renders the full letter text to a single- or multi-page US Letter PDF.
// The first line (candidate name) is set bold and larger, matching a resume header.
export function buildLetterPdf(fullLetterText: string, opts: { boldFirstLine?: boolean } = {}): Uint8Array {
  const PAGE_W = 612, PAGE_H = 792, MARGIN = 72;
  const BODY_SIZE = 11, LEADING = 15.5, NAME_SIZE = 15;
  const maxW = PAGE_W - MARGIN * 2;

  type Line = { text: string; size: number; bold: boolean; gapAfter: number };
  const lines: Line[] = [];
  toWinAnsi(fullLetterText).split(/\r?\n/).forEach((raw, i) => {
    const isName = i === 0 && !!opts.boldFirstLine;
    const size = isName ? NAME_SIZE : BODY_SIZE;
    for (const t of wrapLine(raw, maxW, size, isName)) {
      lines.push({ text: t, size, bold: isName, gapAfter: isName ? 20 : LEADING });
    }
  });

  // Paginate
  const pages: Line[][] = [[]];
  let y = PAGE_H - MARGIN;
  for (const l of lines) {
    if (y - l.gapAfter < MARGIN) { pages.push([]); y = PAGE_H - MARGIN; }
    pages[pages.length - 1].push(l);
    y -= l.gapAfter;
  }

  const streams = pages.map(pg => {
    let cy = PAGE_H - MARGIN;
    const ops: string[] = [];
    for (const l of pg) {
      if (l.text) {
        ops.push(`BT /${l.bold ? 'F2' : 'F1'} ${l.size} Tf 1 0 0 1 ${MARGIN} ${cy.toFixed(2)} Tm (${escapePdfString(l.text)}) Tj ET`);
      }
      cy -= l.gapAfter;
    }
    return ops.join('\n');
  });

  // Object layout: 1 catalog, 2 pages, 3 F1, 4 F2, then (page, content) pairs
  const objs: string[] = [];
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  streams.forEach((s, i) => {
    const pid = pageIds[i], cid = pid + 1;
    objs[pid] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${cid} 0 R >>`;
    objs[cid] = `<< /Length ${latin1Length(s)} >>\nstream\n${s}\nendstream`;
  });

  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets: number[] = [];
  for (let id = 1; id < objs.length; id++) {
    offsets[id] = latin1Length(out);
    out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
  }
  const xref = latin1Length(out);
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objs.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  // Every char is already <= 0xFF, so a straight Latin-1 byte copy is exact.
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
  return bytes;
}

function latin1Length(s: string): number { return s.length; }

// Whether a file input would take a file with this extension/MIME, per its
// `accept` attribute or nearby "Accepted file types" text. No signal either way
// = not clearly rejected.
export function fileTypeAccepted(input: HTMLInputElement, ext: string, mime: string): boolean {
  const accept = (input.accept || '').trim().toLowerCase();
  if (accept) {
    const family = mime.split('/')[0] + '/*';
    return accept.split(',').map(s => s.trim())
      .some(t => t === `.${ext}` || t === mime || t === family || t === '*/*' || t === '*');
  }
  let ancestor: Element | null = input.parentElement;
  for (let depth = 0; depth < 8 && ancestor && ancestor !== document.body; depth++) {
    const m = (ancestor.textContent || '').match(/accepted file types?:?\s*([^\n]{0,120})/i);
    if (m) return new RegExp(`\\b${ext}\\b`, 'i').test(m[0]);
    ancestor = ancestor.parentElement;
  }
  return true;
}
