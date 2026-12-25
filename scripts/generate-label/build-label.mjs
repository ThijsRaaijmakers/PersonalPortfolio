import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import sharp from 'sharp';
import jsQR from 'jsqr';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TARGET_URL = 'https://thijsraaijmakers.me/thomas';
const OUTPUT_HTML = path.join(__dirname, 'label-template.html');
const OUTPUT_PDF = path.join(__dirname, 'thomas-apotheeketiket-a4.pdf');
const OUTPUT_PNG = path.join(__dirname, 'preview-a4.png');
const CROPS_DIR = path.join(__dirname, 'crops');

/**
 * ISO/IEC 15417 Code-128 pattern table (107 patterns, widths of bars/spaces)
 */
const CODE128_PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312',
  '132212', '221213', '221312', '231212', '112232', '122132', '122231', '113222',
  '123122', '123221', '223211', '221132', '221231', '213212', '223112', '312131',
  '311222', '321122', '321221', '312212', '322112', '322211', '212123', '212321',
  '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121',
  '313121', '211331', '231131', '213113', '213311', '213131', '311123', '311321',
  '331121', '312113', '312311', '332111', '314111', '221411', '431111', '111224',
  '111422', '121124', '121421', '141122', '141221', '112214', '112412', '122114',
  '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112',
  '421211', '212141', '214121', '412121', '111143', '111341', '131141', '114113',
  '114311', '411113', '411311', '113141', '114131', '311141', '411131', '211412',
  '211214', '211232', '2331112'
];

function generateCode128Svg(text, barColor = '#102A43') {
  // Start Code B = 104
  const codes = [104];
  let checksum = 104;

  for (let i = 0; i < text.length; i++) {
    const ascii = text.charCodeAt(i);
    if (ascii < 32 || ascii > 126) {
      throw new Error(`Unsupported Code-128B character: ${text[i]}`);
    }
    const val = ascii - 32;
    codes.push(val);
    checksum += val * (i + 1);
  }

  codes.push(checksum % 103);
  codes.push(106); // Stop pattern (13 modules)

  let x = 0;
  const rects = [];
  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code];
    for (let i = 0; i < pattern.length; i++) {
      const w = Number(pattern[i]);
      if (i % 2 === 0) {
        rects.push(`<rect x="${x}" y="0" width="${w}" height="24" fill="${barColor}" />`);
      }
      x += w;
    }
  }

  return `<svg class="barcode-svg" viewBox="0 0 ${x} 24" preserveAspectRatio="none" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${rects.join('')}</svg>`;
}

/**
 * Exact inline GGZ emblem from src/pages/thomas.astro (lines 244-266)
 * variant = 'on-petrol' (for Paneel 1 #00666F header bar) or 'standard' (for light background, e.g. Garantiezegel)
 */
function renderGgzEmblemSvg({ sizeMm = 5.4, variant = 'standard' } = {}) {
  const rectEl =
    variant === 'on-petrol'
      ? `<rect x="1" y="1" width="26" height="26" rx="5" fill="#004E56" stroke="#FFFFFF" stroke-width="1.5" />`
      : `<rect x="1" y="1" width="26" height="26" rx="5" fill="#00666F" />`;

  return `
    <svg
      style="width:${sizeMm}mm;height:${sizeMm}mm;display:block;flex-shrink:0;"
      viewBox="0 0 28 28"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      ${rectEl}
      <path
        d="M14 6.5V19.5M8.5 12H19.5"
        stroke="#FFFFFF"
        stroke-width="2.3"
        stroke-linecap="round"
      />
      <path
        d="M6.5 21.2C9.2 19.6 11.8 19.6 14 21.2C16.2 22.8 18.8 22.8 21.5 21.2"
        stroke="#99F6E4"
        stroke-width="1.6"
        stroke-linecap="round"
      />
    </svg>
  `.trim();
}

/**
 * Exterior crop marks (0.25pt #64748B, strictly outside perimeter with 2.0mm offset)
 */
function renderCropMarks({ x, y, w, h, offset = 2.0, len = 3.0 }) {
  const x2 = x + w;
  const y2 = y + h;
  const lines = [
    // Top-left
    `<line x1="${x - offset - len}" y1="${y}" x2="${x - offset}" y2="${y}" />`,
    `<line x1="${x}" y1="${y - offset - len}" x2="${x}" y2="${y - offset}" />`,
    // Top-right
    `<line x1="${x2 + offset}" y1="${y}" x2="${x2 + offset + len}" y2="${y}" />`,
    `<line x1="${x2}" y1="${y - offset - len}" x2="${x2}" y2="${y - offset}" />`,
    // Bottom-left
    `<line x1="${x - offset - len}" y1="${y2}" x2="${x - offset}" y2="${y2}" />`,
    `<line x1="${x}" y1="${y2 + offset}" x2="${x}" y2="${y2 + offset + len}" />`,
    // Bottom-right
    `<line x1="${x2 + offset}" y1="${y2}" x2="${x2 + offset + len}" y2="${y2}" />`,
    `<line x1="${x2}" y1="${y2 + offset}" x2="${x2}" y2="${y2 + offset + len}" />`,
  ];
  return `<g stroke="#64748B" stroke-width="0.088" stroke-linecap="butt">${lines.join('')}</g>`;
}

/**
 * Exterior fold tick marks at exact 58, 116, 174, 232 mm along a wrap
 */
function renderFoldMarks({ x, y, h, folds = [58, 116, 174, 232], label = 'VOUW' }) {
  const y2 = y + h;
  const items = [];
  for (const fx of folds) {
    const px = x + fx;
    // Top dashed tick + tiny ▾ VOUW caption strictly outside top edge (offset >= 1.8mm)
    items.push(
      `<line x1="${px}" y1="${y - 4.0}" x2="${px}" y2="${y - 1.8}" stroke="#64748B" stroke-width="0.11" stroke-dasharray="0.65 0.45" />`,
      `<text x="${px}" y="${y - 4.45}" text-anchor="middle" fill="#64748B" font-family="'JetBrains Mono', monospace" font-size="1.28" font-weight="600">▾ ${label}</text>`,
      // Bottom dashed tick strictly outside bottom edge (offset >= 1.8mm)
      `<line x1="${px}" y1="${y2 + 1.8}" x2="${px}" y2="${y2 + 4.0}" stroke="#64748B" stroke-width="0.11" stroke-dasharray="0.65 0.45" />`,
      `<text x="${px}" y="${y2 + 5.15}" text-anchor="middle" fill="#64748B" font-family="'JetBrains Mono', monospace" font-size="1.2" font-weight="600">▴</text>`
    );
  }
  return `<g>${items.join('')}</g>`;
}

/**
 * Precision 100.00 mm vector calibration ruler (1 SVG user unit = 1.000 mm)
 */
function renderCalibrationRulerSvg({ x, y }) {
  const ticks = [];
  for (let i = 0; i <= 100; i++) {
    const isMajor = i % 10 === 0;
    const isMid = !isMajor && i % 5 === 0;
    const tickH = isMajor ? 3.4 : isMid ? 2.3 : 1.45;
    const sw = isMajor ? 0.16 : isMid ? 0.11 : 0.08;
    const color = isMajor ? '#102A43' : '#64748B';
    ticks.push(
      `<line x1="${x + i}" y1="${y}" x2="${x + i}" y2="${y + tickH}" stroke="${color}" stroke-width="${sw}" />`
    );
    if (isMajor) {
      const label = i === 100 ? '100 mm' : String(i);
      const anchor = i === 100 ? 'middle' : 'middle';
      ticks.push(
        `<text x="${x + i}" y="${y + 5.2}" text-anchor="${anchor}" fill="#102A43" font-family="'JetBrains Mono', monospace" font-size="1.65" font-weight="600">${label}</text>`
      );
    }
  }
  // Baseline across 0..100 mm
  ticks.unshift(
    `<line x1="${x}" y1="${y}" x2="${x + 100}" y2="${y}" stroke="#102A43" stroke-width="0.16" />`
  );
  return `<g id="calibration-ruler-100mm">${ticks.join('')}</g>`;
}

/**
 * Renders the 5-zone main jar wrap (250mm wide x heightMm high)
 */
function renderJarWrap({ id, topMm, leftMm, heightMm, qrSvgInner, barcodeSvg }) {
  const isCompact = heightMm <= 57.5;
  return `
    <div
      id="${id}"
      class="jar-wrap ${isCompact ? 'jar-wrap--compact' : ''}"
      style="left:${leftMm}mm; top:${topMm}mm; width:250mm; height:${heightMm}mm;"
    >
      <!-- =========================================================== -->
      <!-- PANEEL 1 — VOORKANT (0 - 58 mm): Hoofdetiket                -->
      <!-- =========================================================== -->
      <section class="panel panel-1" data-panel="1" style="left:0mm; width:58mm; height:${heightMm}mm;">
        <!-- Bovenbalk: exact 8.5 mm hoog, vol GGZ Petrol #00666F -->
        <div class="p1-topbar">
          <div class="p1-brand">
            ${renderGgzEmblemSvg({ sizeMm: 5.4, variant: 'on-petrol' })}
            <div class="p1-brand-text">
              <div class="p1-brand-title">MijnGGZ</div>
              <div class="p1-brand-sub">SPOEDAPOTHEEK • KERST</div>
            </div>
          </div>
          <div class="p1-ur-badge" title="Uitsluitend op Recept">UR</div>
        </div>

        <div class="p1-body">
          <!-- Geneesmiddel-kop -->
          <div class="p1-drug-block">
            <div class="p1-rx-meta">℞ VERSTREKKING OP NAAM • RVG 20261225</div>
            <h1 class="p1-drug-name">ORIGANUM VULGARE</h1>
            <div class="p1-drug-sub">Gevriesdroogde Noodsubstantie • 12 g (1 van 1)</div>
          </div>

          <!-- Authentiek Nederlands Apotheek-patiëntblokje -->
          <div class="p1-patient-box">
            <div class="p1-patient-row"><span class="p1-k">PATIËNT</span><span class="p1-sep">:</span><span class="p1-v p1-v-strong">Dhr. T. (Thomas) Sterckx</span></div>
            <div class="p1-patient-row"><span class="p1-k">DOSSIER</span><span class="p1-sep">:</span><span class="p1-v">NL-2026-STR-04 &nbsp;|&nbsp; 25-12-2026</span></div>
            <div class="p1-patient-row"><span class="p1-k">ARTS</span><span class="p1-sep">:</span><span class="p1-v">T. Raaijmakers (AGB 94-02026-K)</span></div>
          </div>

          <!-- Iconische Nederlandse Gele Waarschuwingssticker (#FACC15) -->
          <div class="p1-yellow-sticker">
            <div class="p1-yellow-top">
              <svg class="p1-warn-tri" viewBox="0 0 24 22" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                <path d="M12 1.6L22.6 20.2H1.4L12 1.6Z" fill="#FACC15" stroke="#000000" stroke-width="2.1" stroke-linejoin="round"/>
                <path d="M12 8.0V13.4" stroke="#000000" stroke-width="2.3" stroke-linecap="round"/>
                <circle cx="12" cy="16.9" r="1.35" fill="#000000"/>
              </svg>
              <span class="p1-yellow-title">UITGIFTE GEBLOKKEERD</span>
            </div>
            <div class="p1-yellow-sub">Eerst digitale intake afronden (zie QR-code →)</div>
          </div>
        </div>
      </section>

      <!-- =========================================================== -->
      <!-- PANEEL 2 — RECHTERZIJKANT (58 - 116 mm): De Scan-Zijde      -->
      <!-- =========================================================== -->
      <section class="panel panel-2" data-panel="2" style="left:58mm; width:58mm; height:${heightMm}mm;">
        <div class="p2-inner">
          <!-- Topheader (exact 5.5 mm, subtiel #102A43) -->
          <div class="p2-header">
            <span>VERPLICHTE DIGITALE INTAKE (WVGGZ)</span>
          </div>

          <!-- Vector QR-code: exact 31mm x 31mm met >= 3.2mm spierwitte quiet zone + petrol brackets erbuiten -->
          <div class="p2-qr-frame">
            <!-- 4 subtiele petrol hoek-brackets BUITEN de 3.2mm quiet zone -->
            <svg class="p2-qr-brackets" viewBox="0 0 38 38" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
              <path d="M0.4 3.4V0.4H3.4" stroke="#00666F" stroke-width="0.45" stroke-linecap="square"/>
              <path d="M34.6 0.4H37.6V3.4" stroke="#00666F" stroke-width="0.45" stroke-linecap="square"/>
              <path d="M0.4 34.6V37.6H3.4" stroke="#00666F" stroke-width="0.45" stroke-linecap="square"/>
              <path d="M34.6 37.6H37.6V34.6" stroke="#00666F" stroke-width="0.45" stroke-linecap="square"/>
            </svg>
            <div class="p2-qr-quiet">
              <div class="p2-qr-matrix">
                ${qrSvgInner}
              </div>
            </div>
          </div>

          <!-- Instructie onder de QR-code (5.8pt) -->
          <div class="p2-caption">
            <div class="p2-caption-bold">Scan met uw camera-app om dossier te openen</div>
            <div class="p2-caption-url">thijsraaijmakers.me/thomas</div>
          </div>
        </div>
      </section>

      <!-- =========================================================== -->
      <!-- PANEEL 3 — ACHTERKANT (116 - 174 mm): Bijsluiter & Barcode  -->
      <!-- =========================================================== -->
      <section class="panel panel-3" data-panel="3" style="left:116mm; width:58mm; height:${heightMm}mm;">
        <div class="p3-inner">
          <div class="p3-header">SAMENSTELLING &amp; VOORSCHRIFT • DBC GGZ-2026-HT</div>

          <div class="p3-leaflet">
            <div class="p3-item">
              <span class="p3-label">INDICATIE:</span>
              Acuut gebrek aan duistere humor, verhoogd risico op teleurstelling bij keukenkruiden en structurele feestdagenbelasting.
            </div>
            <div class="p3-item">
              <span class="p3-label">GEBRUIK:</span>
              Niet openen en niet verwerken in pastasaus alvorens de biometrische scan, stressmeting en het MDO volledig zijn afgerond.
            </div>
            <div class="p3-item">
              <span class="p3-label">BIJWERKINGEN:</span>
              Plaatsvervangende schaamte bij schoonfamilie, plotselinge neiging om droevig te kijken, verhoogde behoefte aan gekoelde hoppreparaten.
            </div>
            <div class="p3-item">
              <span class="p3-label">BEWAREN:</span>
              Buiten bereik van keukenkastjes en schoonouders bewaren.
            </div>
          </div>

          <div class="p3-barcode-block">
            <div class="p3-barcode-wrap">
              ${barcodeSvg}
            </div>
            <div class="p3-barcode-meta">
              <span>RVG 20261225</span>
              <span>•</span>
              <span>LOT KERST-26</span>
              <span>•</span>
              <span>EXP 26-12-2026</span>
            </div>
          </div>
        </div>
      </section>

      <!-- =========================================================== -->
      <!-- PANEEL 4 — LINKERZIJKANT (174 - 232 mm): Wet & Pictogrammen -->
      <!-- =========================================================== -->
      <section class="panel panel-4" data-panel="4" style="left:174mm; width:58mm; height:${heightMm}mm;">
        <div class="p4-inner">
          <div class="p4-header">WETTELIJKE KENNISGEVING • ART. 7:450 BW</div>

          <!-- 3 strakke medische vector-pictogrammen naast elkaar -->
          <div class="p4-pictos">
            <!-- 1. Gezichtsscan-icoon -->
            <div class="p4-picto-card">
              <svg class="p4-picto-svg" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                <path d="M4 8.5V5.5C4 4.67 4.67 4 5.5 4H8.5" stroke="#00666F" stroke-width="1.7" stroke-linecap="round"/>
                <path d="M19.5 4H22.5C23.33 4 24 4.67 24 5.5V8.5" stroke="#00666F" stroke-width="1.7" stroke-linecap="round"/>
                <path d="M4 19.5V22.5C4 23.33 4.67 24 5.5 24H8.5" stroke="#00666F" stroke-width="1.7" stroke-linecap="round"/>
                <path d="M19.5 24H22.5C23.33 24 24 23.33 24 22.5V19.5" stroke="#00666F" stroke-width="1.7" stroke-linecap="round"/>
                <circle cx="14" cy="11.5" r="3.4" stroke="#102A43" stroke-width="1.6"/>
                <path d="M8.8 20.2C9.7 17.7 11.7 16.5 14 16.5C16.3 16.5 18.3 17.7 19.2 20.2" stroke="#102A43" stroke-width="1.6" stroke-linecap="round"/>
                <line x1="5.5" y1="14" x2="22.5" y2="14" stroke="#00666F" stroke-width="1.2" stroke-dasharray="1.8 1.4"/>
              </svg>
              <div class="p4-picto-cap">Biometrie vereist</div>
            </div>

            <!-- 2. Hartslag/ECG-icoon -->
            <div class="p4-picto-card">
              <svg class="p4-picto-svg" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                <rect x="3.5" y="4.5" width="21" height="19" rx="3" stroke="#102A43" stroke-width="1.5"/>
                <path d="M5.5 15H9.2L10.9 11.2L13.1 19.4L15.4 8.8L17.4 16.6L18.9 15H22.5" stroke="#00666F" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
                <circle cx="20.8" cy="8.2" r="1.3" fill="#B91C1C"/>
              </svg>
              <div class="p4-picto-cap">Stressmeting</div>
            </div>

            <!-- 3. Mensengroep/MDO-icoon -->
            <div class="p4-picto-card">
              <svg class="p4-picto-svg" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                <circle cx="14" cy="9.5" r="2.9" stroke="#00666F" stroke-width="1.6"/>
                <path d="M9.3 19.8C10.1 17.2 11.8 15.8 14 15.8C16.2 15.8 17.9 17.2 18.7 19.8" stroke="#00666F" stroke-width="1.65" stroke-linecap="round"/>
                <circle cx="7.4" cy="11.3" r="2.1" stroke="#102A43" stroke-width="1.4"/>
                <path d="M4.0 19.8C4.5 17.8 5.8 16.8 7.5 16.8" stroke="#102A43" stroke-width="1.45" stroke-linecap="round"/>
                <circle cx="20.6" cy="11.3" r="2.1" stroke="#102A43" stroke-width="1.4"/>
                <path d="M24.0 19.8C23.5 17.8 22.2 16.8 20.5 16.8" stroke="#102A43" stroke-width="1.45" stroke-linecap="round"/>
              </svg>
              <div class="p4-picto-cap">MDO-akkoord</div>
            </div>
          </div>

          <!-- Formeel kader (5.5pt, border-l-2 in #00666F) -->
          <div class="p4-notice">
            “Let op: dit kruidenpreparaat betreft uitsluitend een tijdelijke overbruggingsverpakking. Uw definitieve kerstmedicatie wordt vrijgegeven na officiële bekrachtiging door uw behandelteam en partner.”
          </div>

          <!-- Klinisch apotheek-keurmerkblokje onderaan -->
          <div class="p4-hallmark">
            <div class="p4-hallmark-l1">MijnGGZ Landelijk Zorgportaal</div>
            <div class="p4-hallmark-l2">Afd. Feestdagen &amp; Familie-Interventie • <span class="mono-strong">BSN •••• •• 842</span></div>
          </div>
        </div>
      </section>

      <!-- =========================================================== -->
      <!-- ZONE 5 — PLAKRAND (232 - 250 mm, exact 18 mm breed)         -->
      <!-- =========================================================== -->
      <section class="glue-tab" data-panel="glue" style="left:232mm; width:18mm; height:${heightMm}mm;">
        <div class="glue-tab-label">PLAKRAND — LIJM HIER &amp; VOUW ONDER PANEEL 1</div>
      </section>
    </div>
  `.trim();
}

/**
 * Renders 1 Authentiek Apotheek-Garantiezegel (126mm x 20mm)
 * - Left flap: 0 - 40mm
 * - Center cap zone: 40 - 86mm (46mm wide) with red dashed boundaries at 40mm & 86mm
 * - Right flap: 86 - 126mm
 */
function renderTamperSeal({ id, leftMm, topMm }) {
  const flapContent = `
    <div class="seal-flap-band"></div>
    <div class="seal-flap-inner">
      <div class="seal-micro-sub">MIJNGGZ • SPOEDAPOTHEEK • NL-2026-STR-04</div>
      <div class="seal-micro-main">NIET VERBREKEN VÓÓR DIGITALE INTAKE • MIJNGGZ</div>
      <div class="seal-micro-sub">GARANTIEZEGEL • ART. 7:450 BW • WVGGZ</div>
    </div>
    <div class="seal-flap-band"></div>
  `;

  return `
    <div id="${id}" class="tamper-seal" style="left:${leftMm}mm; top:${topMm}mm; width:126mm; height:20mm;">
      <!-- Zijflap Links (0 - 40 mm) -->
      <div class="seal-flap" style="left:0mm; width:40mm;">
        ${flapContent}
      </div>

      <!-- Middenzone (40 - 86 mm = exact 46 mm breed, plat bovenop zilveren dop) -->
      <div class="seal-center" style="left:40mm; width:46mm;">
        <div class="seal-center-box">
          ${renderGgzEmblemSvg({ sizeMm: 7.4, variant: 'standard' })}
          <div class="seal-center-text">
            <div class="seal-center-title">VERZEGELD • SPOEDAPOTHEEK</div>
            <div class="seal-center-dossier">NL-2026-STR-04</div>
            <div class="seal-center-meta">AGB 94-02026-K • DBC GGZ-2026-HT</div>
          </div>
        </div>
      </div>

      <!-- Zijflap Rechts (86 - 126 mm) -->
      <div class="seal-flap" style="left:86mm; width:40mm;">
        ${flapContent}
      </div>

      <!-- Subtiele rode stippellijnen exact op de dop-randen (40 mm en 86 mm) -->
      <svg class="seal-perf-overlay" viewBox="0 0 126 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <line x1="40" y1="0.8" x2="40" y2="19.2" stroke="#B91C1C" stroke-width="0.38" stroke-dasharray="1.35 0.95" />
        <line x1="86" y1="0.8" x2="86" y2="19.2" stroke="#B91C1C" stroke-width="0.38" stroke-dasharray="1.35 0.95" />
      </svg>
    </div>
  `.trim();
}

async function buildHtmlTemplate() {
  // Generate pure vector SVG QR code (Error Correction Level Q, pure #000000 on #FFFFFF, margin 0 because we enforce exact 3.2mm CSS quiet zone)
  const rawQrSvg = await QRCode.toString(TARGET_URL, {
    type: 'svg',
    errorCorrectionLevel: 'Q',
    margin: 0,
    color: {
      dark: '#000000',
      light: '#FFFFFF',
    },
  });

  // Ensure SVG fills exact 31mm x 31mm container cleanly
  const qrSvgInner = rawQrSvg.replace(
    '<svg ',
    '<svg style="width:31mm;height:31mm;display:block;" '
  );

  const barcodeSvg = generateCode128Svg('NL-2026-STR-04', '#102A43');

  // Exact A4 Landscape positions (all strictly inside 12mm safe printer margins)
  // Page: 297mm x 210mm
  // Element D (Ruler + Print instructions): y = 13.0mm .. 21.0mm, x = 23.5mm .. 273.5mm
  // Element A (Hoofdwikkel 250 x 60mm): x = 23.5mm, y = 30.5mm .. 90.5mm
  // Element B (Reservewikkel 250 x 57mm): x = 23.5mm, y = 103.5mm .. 160.5mm
  // Element C1 (Garantiezegel 1, 126 x 20mm): x = 16.5mm, y = 173.0mm .. 193.0mm
  // Element C2 (Garantiezegel 2, 126 x 20mm): x = 154.5mm, y = 173.0mm .. 193.0mm

  const guidesSvg = `
    <svg class="page-guides" viewBox="0 0 297 210" width="297mm" height="210mm" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <!-- 100 mm Calibration Ruler at x=23.5mm, y=15.8mm -->
      ${renderCalibrationRulerSvg({ x: 23.5, y: 15.8 })}

      <!-- Sheet section labels outside cut areas -->
      <text x="23.5" y="14.4" fill="#102A43" font-family="'Inter', sans-serif" font-size="2.05" font-weight="700">
        SCHAALCONTROLE: EXACT 100 mm — Print op 'Werkelijk formaat / 100%' (NIET passend maken)
      </text>
      <text x="132" y="18.3" fill="#475569" font-family="'Inter', sans-serif" font-size="1.65" font-weight="500">
        Euroma Oregano (58×58 mm) • Knip langs de buitenste snijtekens • Vouw scherp op 58 / 116 / 174 / 232 mm
      </text>
      <text x="132" y="20.7" fill="#64748B" font-family="'JetBrains Mono', monospace" font-size="1.45" font-weight="500">
        [A] Hoofdwikkel 250×60 mm   •   [B] Reservewikkel 250×57 mm   •   [C] 2× Dop-Garantiezegel 126×20 mm
      </text>

      <!-- Subtle outside element identifiers (shortened to stay strictly left of first fold/cap tick) -->
      <text x="25.7" y="27.8" fill="#00666F" font-family="'JetBrains Mono', monospace" font-size="1.35" font-weight="700">
        ELEMENT A — HOOFDWIKKEL (250 × 60 mm)
      </text>
      <text x="25.7" y="100.8" fill="#475569" font-family="'JetBrains Mono', monospace" font-size="1.35" font-weight="600">
        ELEMENT B — RESERVEWIKKEL (250 × 57 mm)
      </text>
      <text x="18.7" y="170.3" fill="#00666F" font-family="'JetBrains Mono', monospace" font-size="1.32" font-weight="700">
        ELEMENT C1 — DOP-ZEGEL 1 (126 × 20 mm)
      </text>
      <text x="156.7" y="170.3" fill="#00666F" font-family="'JetBrains Mono', monospace" font-size="1.32" font-weight="700">
        ELEMENT C2 — DOP-ZEGEL 2 (126 × 20 mm)
      </text>

      <!-- Element A Crop Marks & Fold Ticks (x=23.5, y=30.5, w=250, h=60) -->
      ${renderCropMarks({ x: 23.5, y: 30.5, w: 250, h: 60, offset: 2.0, len: 3.0 })}
      ${renderFoldMarks({ x: 23.5, y: 30.5, h: 60, folds: [58, 116, 174, 232], label: 'VOUW' })}

      <!-- Element B Crop Marks & Fold Ticks (x=23.5, y=103.5, w=250, h=57) -->
      ${renderCropMarks({ x: 23.5, y: 103.5, w: 250, h: 57, offset: 2.0, len: 3.0 })}
      ${renderFoldMarks({ x: 23.5, y: 103.5, h: 57, folds: [58, 116, 174, 232], label: 'VOUW' })}

      <!-- Element C1 Crop Marks & Cap-Rim Ticks (x=16.5, y=173.0, w=126, h=20) -->
      ${renderCropMarks({ x: 16.5, y: 173.0, w: 126, h: 20, offset: 2.0, len: 2.2 })}
      ${renderFoldMarks({ x: 16.5, y: 173.0, h: 20, folds: [40, 86], label: 'DOP' })}

      <!-- Element C2 Crop Marks & Cap-Rim Ticks (x=154.5, y=173.0, w=126, h=20) -->
      ${renderCropMarks({ x: 154.5, y: 173.0, w: 126, h: 20, offset: 2.0, len: 2.2 })}
      ${renderFoldMarks({ x: 154.5, y: 173.0, h: 20, folds: [40, 86], label: 'DOP' })}
    </svg>
  `;

  return `<!doctype html>
<html lang="nl">
<head>
  <meta charset="utf-8" />
  <title>MijnGGZ Spoedapotheek — A4 Print-Ready Etiket (NL-2026-STR-04)</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400;1,500&family=JetBrains+Mono:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    @page {
      size: 297mm 210mm;
      margin: 0;
    }

    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }

    html, body {
      margin: 0;
      padding: 0;
      width: 297mm;
      height: 210mm;
      overflow: hidden;
      background: #FFFFFF;
      color: #102A43;
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }

    .sheet {
      position: relative;
      width: 297mm;
      height: 210mm;
      background: #FFFFFF;
      overflow: hidden;
    }

    .page-guides {
      position: absolute;
      inset: 0;
      width: 297mm;
      height: 210mm;
      pointer-events: none;
      z-index: 20;
    }

    /* ================================================================= */
    /* HOOFDWIKKEL & RESERVEWIKKEL (250mm x 60mm / 57mm)                 */
    /* Geen zwarte buitenrand zodat na uitknippen geen lijn achterblijft */
    /* ================================================================= */
    .jar-wrap {
      position: absolute;
      background: #FFFFFF;
      overflow: hidden;
      z-index: 10;
    }

    .panel {
      position: absolute;
      top: 0;
      background: #FFFFFF;
      overflow: hidden;
    }

    /* Subtiele onderbalk-accentlijn over de 4 zichtbare panelen */
    .panel::after {
      content: '';
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 0.75mm;
      background: #00666F;
    }

    /* ----------------------------------------------------------------- */
    /* PANEEL 1 — VOORKANT (0 - 58 mm)                                   */
    /* Veilige marge vanaf vouwlijnen: 4.2 mm (>= 3.5 mm)                */
    /* ----------------------------------------------------------------- */
    .p1-topbar {
      width: 100%;
      height: 8.5mm;
      background: #00666F;
      padding: 0 4.2mm;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .p1-brand {
      display: flex;
      align-items: center;
      gap: 1.8mm;
    }

    .p1-brand-text {
      display: flex;
      flex-direction: column;
      line-height: 1.05;
    }

    .p1-brand-title {
      color: #FFFFFF;
      font-size: 8.3pt;
      font-weight: 800;
      letter-spacing: -0.015em;
    }

    .p1-brand-sub {
      color: #CCFBF1;
      font-family: 'JetBrains Mono', monospace;
      font-size: 4.4pt;
      font-weight: 600;
      letter-spacing: 0.04em;
      margin-top: 0.25mm;
    }

    .p1-ur-badge {
      background: #FFFFFF;
      color: #00666F;
      font-family: 'Inter', sans-serif;
      font-size: 6.2pt;
      font-weight: 800;
      letter-spacing: 0.04em;
      padding: 0.55mm 1.55mm;
      border-radius: 0.6mm;
      line-height: 1;
    }

    .p1-body {
      height: calc(100% - 8.5mm - 0.75mm);
      padding: 2.3mm 4.2mm 2.5mm 4.2mm;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }

    .jar-wrap--compact .p1-body {
      padding: 1.7mm 4.2mm 2.0mm 4.2mm;
    }

    .p1-drug-block {
      display: flex;
      flex-direction: column;
      gap: 0.45mm;
    }

    .p1-rx-meta {
      font-family: 'JetBrains Mono', monospace;
      font-size: 4.6pt;
      font-weight: 700;
      color: #00666F;
      letter-spacing: 0.03em;
    }

    .p1-drug-name {
      margin: 0;
      font-size: 10.6pt;
      font-weight: 800;
      color: #102A43;
      letter-spacing: -0.01em;
      line-height: 1.08;
    }

    .p1-drug-sub {
      font-size: 6.15pt;
      font-weight: 600;
      color: #334E68;
      letter-spacing: -0.012em;
      line-height: 1.2;
      white-space: nowrap;
    }

    .p1-patient-box {
      background: #F4F7F8;
      border: 0.28mm solid #D9E2EC;
      border-left: 0.75mm solid #00666F;
      border-radius: 0.7mm;
      padding: 1.55mm 1.8mm;
      display: flex;
      flex-direction: column;
      gap: 0.65mm;
      font-family: 'JetBrains Mono', monospace;
      font-size: 5.5pt;
      line-height: 1.22;
      color: #102A43;
    }

    .jar-wrap--compact .p1-patient-box {
      padding: 1.25mm 1.7mm;
      gap: 0.45mm;
    }

    .p1-patient-row {
      display: flex;
      align-items: baseline;
      white-space: nowrap;
      letter-spacing: -0.02em;
    }

    .p1-k {
      width: 9.2mm;
      flex-shrink: 0;
      font-weight: 700;
      color: #486581;
    }

    .p1-sep {
      width: 2.0mm;
      flex-shrink: 0;
      color: #627D98;
      font-weight: 600;
    }

    .p1-v {
      font-weight: 500;
      color: #102A43;
    }

    .p1-v-strong {
      font-weight: 700;
    }

    /* Iconische Nederlandse Gele Waarschuwingssticker */
    .p1-yellow-sticker {
      background: #FACC15;
      border: 1pt solid #000000;
      border-radius: 0.7mm;
      padding: 1.45mm 2.0mm 1.35mm 2.0mm;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      color: #000000;
    }

    .jar-wrap--compact .p1-yellow-sticker {
      padding: 1.15mm 1.8mm 1.1mm 1.8mm;
    }

    .p1-yellow-top {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 1.4mm;
    }

    .p1-warn-tri {
      width: 3.3mm;
      height: 3.0mm;
      flex-shrink: 0;
      display: block;
    }

    .p1-yellow-title {
      font-size: 7.0pt;
      font-weight: 800;
      letter-spacing: 0.025em;
      line-height: 1.05;
      color: #000000;
    }

    .p1-yellow-sub {
      margin-top: 0.45mm;
      font-size: 5.5pt;
      font-weight: 600;
      line-height: 1.1;
      color: #000000;
      white-space: nowrap;
    }

    /* ----------------------------------------------------------------- */
    /* PANEEL 2 — RECHTERZIJKANT (58 - 116 mm): De Scan-Zijde            */
    /* ----------------------------------------------------------------- */
    .p2-inner {
      height: calc(100% - 0.75mm);
      padding: 2.3mm 4.2mm 2.3mm 4.2mm;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: space-between;
    }

    .jar-wrap--compact .p2-inner {
      padding: 1.7mm 4.2mm 1.7mm 4.2mm;
    }

    .p2-header {
      width: 100%;
      height: 5.5mm;
      background: #102A43;
      color: #FFFFFF;
      border-radius: 0.6mm;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 5.3pt;
      font-weight: 700;
      letter-spacing: 0.035em;
      white-space: nowrap;
    }

    .p2-qr-frame {
      position: relative;
      width: 38.0mm;
      height: 38.0mm;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    .p2-qr-brackets {
      position: absolute;
      inset: 0;
      width: 38.0mm;
      height: 38.0mm;
      pointer-events: none;
    }

    /* Exact 3.2mm spierwitte quiet zone rondom de 31mm x 31mm QR matrix */
    .p2-qr-quiet {
      width: 37.4mm;
      height: 37.4mm;
      padding: 3.2mm;
      background: #FFFFFF;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .p2-qr-matrix {
      width: 31.0mm;
      height: 31.0mm;
      background: #FFFFFF;
      flex-shrink: 0;
    }

    .p2-caption {
      width: 100%;
      text-align: center;
      display: flex;
      flex-direction: column;
      gap: 0.35mm;
    }

    .p2-caption-bold {
      font-size: 5.8pt;
      font-weight: 700;
      color: #102A43;
      line-height: 1.15;
      white-space: nowrap;
    }

    .p2-caption-url {
      font-family: 'JetBrains Mono', monospace;
      font-size: 5.6pt;
      font-weight: 700;
      color: #00666F;
      line-height: 1.15;
    }

    /* ----------------------------------------------------------------- */
    /* PANEEL 3 — ACHTERKANT (116 - 174 mm): Bijsluiter & Barcode        */
    /* ----------------------------------------------------------------- */
    .p3-inner {
      height: calc(100% - 0.75mm);
      padding: 2.3mm 4.2mm 2.2mm 4.2mm;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }

    .jar-wrap--compact .p3-inner {
      padding: 1.7mm 4.2mm 1.7mm 4.2mm;
    }

    .p3-header,
    .p4-header {
      width: 100%;
      background: #F4F7F8;
      border: 0.25mm solid #D9E2EC;
      border-bottom: 0.45mm solid #00666F;
      border-radius: 0.5mm;
      padding: 1.0mm 1.4mm;
      font-family: 'JetBrains Mono', monospace;
      font-size: 4.75pt;
      font-weight: 700;
      color: #102A43;
      letter-spacing: 0.015em;
      text-align: center;
      white-space: nowrap;
    }

    .p3-leaflet {
      display: flex;
      flex-direction: column;
      gap: 1.15mm;
      padding: 0.4mm 0;
    }

    .jar-wrap--compact .p3-leaflet {
      gap: 0.8mm;
    }

    .p3-item {
      font-size: 5.3pt;
      line-height: 1.24;
      color: #102A43;
      text-align: left;
    }

    .jar-wrap--compact .p3-item {
      font-size: 5.15pt;
      line-height: 1.21;
    }

    .p3-label {
      font-weight: 800;
      color: #00666F;
      letter-spacing: 0.01em;
    }

    .p3-barcode-block {
      background: #FFFFFF;
      border: 0.25mm solid #D9E2EC;
      border-radius: 0.6mm;
      padding: 1.2mm 1.8mm 1.0mm 1.8mm;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.7mm;
    }

    .jar-wrap--compact .p3-barcode-block {
      padding: 0.95mm 1.8mm 0.85mm 1.8mm;
      gap: 0.55mm;
    }

    .p3-barcode-wrap {
      width: 44.0mm;
      height: 5.8mm;
    }

    .jar-wrap--compact .p3-barcode-wrap {
      height: 5.2mm;
    }

    .barcode-svg {
      width: 100%;
      height: 100%;
      display: block;
    }

    .p3-barcode-meta {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-family: 'JetBrains Mono', monospace;
      font-size: 4.85pt;
      font-weight: 600;
      color: #102A43;
      white-space: nowrap;
    }

    /* ----------------------------------------------------------------- */
    /* PANEEL 4 — LINKERZIJKANT (174 - 232 mm): Wet & Pictogrammen       */
    /* ----------------------------------------------------------------- */
    .p4-inner {
      height: calc(100% - 0.75mm);
      padding: 2.3mm 4.2mm 2.2mm 4.2mm;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }

    .jar-wrap--compact .p4-inner {
      padding: 1.7mm 4.2mm 1.7mm 4.2mm;
    }

    .p4-pictos {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 1.5mm;
      width: 100%;
    }

    .p4-picto-card {
      background: #F4F7F8;
      border: 0.25mm solid #D9E2EC;
      border-radius: 0.7mm;
      padding: 1.3mm 0.6mm 1.1mm 0.6mm;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.75mm;
    }

    .jar-wrap--compact .p4-picto-card {
      padding: 1.0mm 0.5mm 0.9mm 0.5mm;
      gap: 0.55mm;
    }

    .p4-picto-svg {
      width: 6.4mm;
      height: 6.4mm;
      display: block;
    }

    .jar-wrap--compact .p4-picto-svg {
      width: 5.9mm;
      height: 5.9mm;
    }

    .p4-picto-cap {
      font-size: 4.45pt;
      font-weight: 700;
      color: #102A43;
      text-align: center;
      line-height: 1.05;
      white-space: nowrap;
    }

    .p4-notice {
      background: #F4F7F8;
      border: 0.25mm solid #D9E2EC;
      border-left: 0.75mm solid #00666F;
      border-radius: 0.6mm;
      padding: 1.85mm 2.1mm;
      font-size: 5.4pt;
      font-style: italic;
      font-weight: 500;
      line-height: 1.28;
      color: #102A43;
    }

    .jar-wrap--compact .p4-notice {
      padding: 1.45mm 2.0mm;
      font-size: 5.25pt;
      line-height: 1.24;
    }

    .p4-hallmark {
      background: #F8FAFB;
      border: 0.25mm solid #D9E2EC;
      border-radius: 0.6mm;
      padding: 1.15mm 1.6mm;
      text-align: center;
      display: flex;
      flex-direction: column;
      gap: 0.25mm;
    }

    .p4-hallmark-l1 {
      font-size: 4.75pt;
      font-weight: 700;
      color: #00666F;
      line-height: 1.15;
    }

    .p4-hallmark-l2 {
      font-size: 4.45pt;
      font-weight: 600;
      color: #334E68;
      line-height: 1.15;
      white-space: nowrap;
    }

    .mono-strong {
      font-family: 'JetBrains Mono', monospace;
      font-weight: 700;
      color: #102A43;
    }

    /* ----------------------------------------------------------------- */
    /* ZONE 5 — PLAKRAND (232 - 250 mm = 18 mm breed)                    */
    /* ----------------------------------------------------------------- */
    .glue-tab {
      position: absolute;
      top: 0;
      background-color: #F4F7F8;
      background-image: repeating-linear-gradient(
        -45deg,
        #F4F7F8,
        #F4F7F8 1.6mm,
        #E5ECF2 1.6mm,
        #E5ECF2 2.4mm
      );
      border-left: 0.22mm dashed #CBD5E1;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }

    .glue-tab-label {
      writing-mode: vertical-rl;
      transform: rotate(180deg);
      font-family: 'JetBrains Mono', monospace;
      font-size: 4.85pt;
      font-weight: 700;
      letter-spacing: 0.04em;
      color: #64748B;
      background: rgba(248, 250, 252, 0.88);
      padding: 1.8mm 0.85mm;
      border-radius: 0.5mm;
      border: 0.2mm solid #D9E2EC;
      white-space: nowrap;
    }

    /* ================================================================= */
    /* ELEMENT C — 2x DOP-GARANTIEZEGEL (126 mm x 20 mm)                 */
    /* ================================================================= */
    .tamper-seal {
      position: absolute;
      background: #F4F7F8;
      overflow: hidden;
      z-index: 10;
    }

    .seal-flap {
      position: absolute;
      top: 0;
      height: 20mm;
      background-color: #F4F7F8;
      background-image:
        repeating-linear-gradient(
          45deg,
          rgba(0, 102, 111, 0.045) 0mm,
          rgba(0, 102, 111, 0.045) 0.9mm,
          transparent 0.9mm,
          transparent 2.2mm
        ),
        repeating-linear-gradient(
          -45deg,
          rgba(16, 42, 67, 0.035) 0mm,
          rgba(16, 42, 67, 0.035) 0.9mm,
          transparent 0.9mm,
          transparent 2.2mm
        );
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }

    .seal-flap-band {
      width: 100%;
      height: 1.35mm;
      background: repeating-linear-gradient(
        90deg,
        #00666F 0mm,
        #00666F 2.2mm,
        #102A43 2.2mm,
        #102A43 4.4mm
      );
    }

    .seal-flap-inner {
      flex: 1;
      padding: 0 2.2mm;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.75mm;
      text-align: center;
    }

    .seal-micro-main {
      font-family: 'Inter', sans-serif;
      font-size: 3.85pt;
      font-weight: 800;
      color: #102A43;
      letter-spacing: 0.015em;
      white-space: nowrap;
      background: rgba(255, 255, 255, 0.9);
      border: 0.2mm solid #D9E2EC;
      border-radius: 0.4mm;
      padding: 0.45mm 1.1mm;
    }

    .seal-micro-sub {
      font-family: 'JetBrains Mono', monospace;
      font-size: 3.45pt;
      font-weight: 600;
      color: #00666F;
      letter-spacing: 0.03em;
      white-space: nowrap;
    }

    .seal-center {
      position: absolute;
      top: 0;
      height: 20mm;
      background: #FFFFFF;
      padding: 1.45mm 2.1mm;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .seal-center-box {
      width: 100%;
      height: 100%;
      background: #FFFFFF;
      border: 0.45mm solid #102A43;
      box-shadow: inset 0 0 0 0.35mm #00666F;
      border-radius: 0.8mm;
      padding: 0 2.0mm;
      display: flex;
      align-items: center;
      gap: 2.0mm;
    }

    .seal-center-text {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: 0.35mm;
    }

    .seal-center-title {
      font-size: 4.85pt;
      font-weight: 800;
      color: #B91C1C;
      letter-spacing: 0.02em;
      line-height: 1.1;
      white-space: nowrap;
    }

    .seal-center-dossier {
      font-family: 'JetBrains Mono', monospace;
      font-size: 5.5pt;
      font-weight: 700;
      color: #102A43;
      line-height: 1.1;
      white-space: nowrap;
    }

    .seal-center-meta {
      font-family: 'JetBrains Mono', monospace;
      font-size: 3.65pt;
      font-weight: 600;
      color: #00666F;
      line-height: 1.1;
      white-space: nowrap;
    }

    .seal-perf-overlay {
      position: absolute;
      inset: 0;
      width: 126mm;
      height: 20mm;
      pointer-events: none;
    }
  </style>
</head>
<body>
  <main class="sheet">
    ${guidesSvg}

    <!-- ELEMENT A: Hoofdwikkel (250 mm x 60 mm) -->
    ${renderJarWrap({
      id: 'wrap-main-60',
      leftMm: 23.5,
      topMm: 30.5,
      heightMm: 60,
      qrSvgInner,
      barcodeSvg,
    })}

    <!-- ELEMENT B: Reservewikkel (250 mm x 57 mm) -->
    ${renderJarWrap({
      id: 'wrap-reserve-57',
      leftMm: 23.5,
      topMm: 103.5,
      heightMm: 57,
      qrSvgInner,
      barcodeSvg,
    })}

    <!-- ELEMENT C: 2x Dop-Garantiezegel (126 mm x 20 mm) -->
    ${renderTamperSeal({ id: 'seal-1', leftMm: 16.5, topMm: 173.0 })}
    ${renderTamperSeal({ id: 'seal-2', leftMm: 154.5, topMm: 173.0 })}
  </main>
</body>
</html>`;
}

function findBrowserExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Geen Chrome of Edge installatie gevonden voor headless vector PDF rendering.');
}

/**
 * Minimal Chrome DevTools Protocol client using Node 24 native WebSocket
 */
class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });

    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method && this.events.has(msg.method)) {
        for (const handler of this.events.get(msg.method)) {
          handler(msg.params || {});
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timeout waiting for CDP event ${method}`));
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        const list = this.events.get(method) || [];
        this.events.set(
          method,
          list.filter((fn) => fn !== handler)
        );
        resolve(params);
      };
      const list = this.events.get(method) || [];
      list.push(handler);
      this.events.set(method, list);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function renderPdfAndPreview(htmlContent) {
  // Serve HTML over transient localhost HTTP server so Google Fonts load cleanly
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(htmlContent);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: httpPort } = server.address();
  const pageUrl = `http://127.0.0.1:${httpPort}/`;

  const browserPath = findBrowserExecutable();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mijnggz-label-chrome-'));

  const chrome = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--font-render-hinting=none',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let browserWsUrl = null;
  try {
    browserWsUrl = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => reject(new Error(`Chrome CDP startup timeout: ${stderrBuf}`)), 15000);
      chrome.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\r\n]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      chrome.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely (${code}): ${stderrBuf}`));
      });
    });

    const debugPort = new URL(browserWsUrl).port;
    const targetsResp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = await targetsResp.json();
    const pageTarget = targets.find((t) => t.type === 'page');
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Geen Chrome page target gevonden.');
    }

    const cdp = new CdpSession(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // Exact A4 Landscape CSS pixel viewport (96 CSS px per inch = 3.779527559 px/mm)
    const a4WidthPx = Math.ceil((297 * 96) / 25.4);  // 1123
    const a4HeightPx = Math.ceil((210 * 96) / 25.4); // 794

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: a4WidthPx,
      height: a4HeightPx,
      deviceScaleFactor: 3.125, // ~300 DPI (3.125 * 96 = 300 DPI -> 3509 x 2481 px)
      mobile: false,
    });

    const loadPromise = cdp.waitForEvent('Page.loadEventFired', 20000);
    await cdp.send('Page.navigate', { url: pageUrl });
    await loadPromise;

    // Wait for Google Fonts (Inter + JetBrains Mono) to finish loading completely
    const fontCheck = await cdp.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `
        (async () => {
          await document.fonts.ready;
          await new Promise(r => setTimeout(r, 250));
          return {
            fontsLoaded: document.fonts.size,
            interLoaded: document.fonts.check('700 12px Inter'),
            monoLoaded: document.fonts.check('600 12px "JetBrains Mono"'),
          };
        })()
      `,
    });
    console.log('Fonts status:', fontCheck.result.value);

    // Perform automated millimeter geometry & fold-margin audit directly in Chromium DOM!
    const auditResult = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `
        (() => {
          const sheet = document.querySelector('.sheet').getBoundingClientRect();
          const pxPerMm = sheet.width / 297.0;
          const issues = [];

          // 1. Check every panel & card for text clipping / overflow
          const checkSelectors = [
            '.panel', '.p1-body', '.p1-patient-box', '.p1-yellow-sticker',
            '.p2-inner', '.p3-inner', '.p3-barcode-block', '.p4-inner',
            '.p4-picto-card', '.p4-notice', '.p4-hallmark',
            '.tamper-seal', '.seal-flap-inner', '.seal-center-box'
          ];
          for (const sel of checkSelectors) {
            document.querySelectorAll(sel).forEach((el, idx) => {
              if (el.scrollWidth > el.clientWidth + 1.5 || el.scrollHeight > el.clientHeight + 1.5) {
                issues.push(\`OVERFLOW in \${sel}[\${idx}]: scroll=(\${el.scrollWidth}x\${el.scrollHeight}) client=(\${el.clientWidth}x\${el.clientHeight})\`);
              }
            });
          }

          // 2. Check >= 3.5 mm safe margin from fold lines on all content children inside panels 1..4
          document.querySelectorAll('.jar-wrap').forEach((wrap) => {
            const wrapId = wrap.id;
            wrap.querySelectorAll('.panel').forEach((panel) => {
              const pRect = panel.getBoundingClientRect();
              const pNum = panel.getAttribute('data-panel');
              const contentEls = panel.querySelectorAll(
                '.p1-brand, .p1-ur-badge, .p1-drug-block, .p1-patient-box, .p1-yellow-sticker, ' +
                '.p2-header, .p2-qr-matrix, .p2-caption-bold, .p2-caption-url, ' +
                '.p3-header, .p3-leaflet, .p3-barcode-block, ' +
                '.p4-header, .p4-pictos, .p4-notice, .p4-hallmark'
              );
              contentEls.forEach((el) => {
                const r = el.getBoundingClientRect();
                const leftMarginMm = (r.left - pRect.left) / pxPerMm;
                const rightMarginMm = (pRect.right - r.right) / pxPerMm;
                if (leftMarginMm < 3.45 || rightMarginMm < 3.45) {
                  issues.push(\`\${wrapId} panel \${pNum} (\${el.className}): margin left=\${leftMarginMm.toFixed(2)}mm right=\${rightMarginMm.toFixed(2)}mm (< 3.5mm)\`);
                }
              });
            });
          });

          // 3. Measure QR matrix & quiet zone in mm
          const qrMatrix = document.querySelector('#wrap-main-60 .p2-qr-matrix').getBoundingClientRect();
          const qrQuiet = document.querySelector('#wrap-main-60 .p2-qr-quiet').getBoundingClientRect();

          // 4. Measure 100mm ruler exact span
          const rulerLines = document.querySelectorAll('#calibration-ruler-100mm line');
          const baseLine = rulerLines[0].getBoundingClientRect();

          return {
            pxPerMm,
            qrMatrixMm: {
              w: Number((qrMatrix.width / pxPerMm).toFixed(2)),
              h: Number((qrMatrix.height / pxPerMm).toFixed(2)),
            },
            qrQuietZoneEachSideMm: Number((((qrQuiet.width - qrMatrix.width) / 2) / pxPerMm).toFixed(2)),
            rulerWidthMm: Number((baseLine.width / pxPerMm).toFixed(2)),
            issues,
          };
        })()
      `,
    });

    console.log('DOM Millimeter Audit:', JSON.stringify(auditResult.result.value, null, 2));
    if (auditResult.result.value.issues.length > 0) {
      throw new Error(`Layout audit failed:\n${auditResult.result.value.issues.join('\n')}`);
    }

    // Export 100% Vector A4 Landscape PDF (exact 297mm x 210mm @page, 100% scale, 0 margins)
    await cdp.send('Emulation.setEmulatedMedia', { media: 'print' });
    const pdfRes = await cdp.send('Page.printToPDF', {
      landscape: false,
      preferCSSPageSize: true,
      printBackground: true,
      paperWidth: 297 / 25.4,
      paperHeight: 210 / 25.4,
      marginTop: 0,
      marginBottom: 0,
      marginLeft: 0,
      marginRight: 0,
      scale: 1,
    });
    fs.writeFileSync(OUTPUT_PDF, Buffer.from(pdfRes.data, 'base64'));

    // Export 300 DPI PNG preview of the exact 297mm x 210mm sheet
    const exactCssW = (297 * 96) / 25.4;
    const exactCssH = (210 * 96) / 25.4;
    const pngRes = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      clip: {
        x: 0,
        y: 0,
        width: exactCssW,
        height: exactCssH,
        scale: 1,
      },
    });
    fs.writeFileSync(OUTPUT_PNG, Buffer.from(pngRes.data, 'base64'));

    cdp.close();
  } finally {
    try {
      chrome.kill();
    } catch {}
    server.close();
    setTimeout(() => {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }, 500);
  }
}

async function verifyOutputs() {
  // 1. Verify PDF dimensions, page count & vector content
  const pdfBytes = fs.readFileSync(OUTPUT_PDF);
  const pdfText = pdfBytes.toString('latin1');
  const countMatches = [...pdfText.matchAll(/\/Type\s*\/Pages[\s\S]{0,120}?\/Count\s+(\d+)/g)];
  const pageCount = countMatches.length > 0 ? Number(countMatches[0][1]) : null;
  const mediaBoxMatch = pdfText.match(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/);

  let pdfWidthMm = null;
  let pdfHeightMm = null;
  if (mediaBoxMatch) {
    const wPt = Number(mediaBoxMatch[3]) - Number(mediaBoxMatch[1]);
    const hPt = Number(mediaBoxMatch[4]) - Number(mediaBoxMatch[2]);
    pdfWidthMm = Number(((wPt * 25.4) / 72).toFixed(2));
    pdfHeightMm = Number(((hPt * 25.4) / 72).toFixed(2));
  }

  console.log(`PDF verificatie: pagina's=${pageCount}, formaat=${pdfWidthMm} x ${pdfHeightMm} mm, grootte=${(pdfBytes.length / 1024).toFixed(1)} KB`);
  if (pageCount !== 1) {
    throw new Error(`Verwachtte exact 1 PDF-pagina, maar vond: ${pageCount}`);
  }
  if (Math.abs(pdfWidthMm - 297) > 0.3 || Math.abs(pdfHeightMm - 210) > 0.3) {
    throw new Error(`PDF MediaBox wijkt af van 297x210 mm: ${pdfWidthMm}x${pdfHeightMm} mm`);
  }

  // 2. Verify high-res PNG & decode QR code directly from rendered preview-a4.png!
  const meta = await sharp(OUTPUT_PNG).metadata();
  const pxPerMmX = meta.width / 297;
  const pxPerMmY = meta.height / 210;

  // Panel 2 of Element A sits at x = 23.5 + 58 = 81.5mm (width 58mm), y = 30.5mm (height 60mm)
  const qrCropLeft = Math.round(81.5 * pxPerMmX);
  const qrCropTop = Math.round(30.5 * pxPerMmY);
  const qrCropWidth = Math.round(58 * pxPerMmX);
  const qrCropHeight = Math.round(60 * pxPerMmY);

  const { data, info } = await sharp(OUTPUT_PNG)
    .extract({ left: qrCropLeft, top: qrCropTop, width: qrCropWidth, height: qrCropHeight })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const decoded = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  if (!decoded || decoded.data !== TARGET_URL) {
    throw new Error(`QR-code decode check mislukt! Gevonden: ${decoded ? decoded.data : 'null'}`);
  }
  console.log(`QR-code decode check GESLAAGD: "${decoded.data}" (op 300 DPI PNG ${meta.width}x${meta.height}px)`);

  // 3. Optional zoomed-in inspection crops (enabled via --crops)
  if (process.argv.includes('--crops')) {
    fs.mkdirSync(CROPS_DIR, { recursive: true });
    await sharp(OUTPUT_PNG)
      .extract({
        left: Math.round(18 * pxPerMmX),
        top: Math.round(25 * pxPerMmY),
        width: Math.round(132 * pxPerMmX),
        height: Math.round(70 * pxPerMmY),
      })
      .toFile(path.join(CROPS_DIR, 'crop-panels-1-2.png'));

    await sharp(OUTPUT_PNG)
      .extract({
        left: Math.round(138 * pxPerMmX),
        top: Math.round(25 * pxPerMmY),
        width: Math.round(142 * pxPerMmX),
        height: Math.round(70 * pxPerMmY),
      })
      .toFile(path.join(CROPS_DIR, 'crop-panels-3-4-glue.png'));

    await sharp(OUTPUT_PNG)
      .extract({
        left: Math.round(18 * pxPerMmX),
        top: Math.round(98 * pxPerMmY),
        width: Math.round(262 * pxPerMmX),
        height: Math.round(67 * pxPerMmY),
      })
      .toFile(path.join(CROPS_DIR, 'crop-reserve-57mm.png'));

    await sharp(OUTPUT_PNG)
      .extract({
        left: Math.round(11 * pxPerMmX),
        top: Math.round(167 * pxPerMmY),
        width: Math.round(138 * pxPerMmX),
        height: Math.round(32 * pxPerMmY),
      })
      .toFile(path.join(CROPS_DIR, 'crop-seal-c1.png'));
  }
}

async function main() {
  console.log('Genereren van MijnGGZ A4 vector apotheeketiket + garantiezegels...');
  const html = await buildHtmlTemplate();
  fs.writeFileSync(OUTPUT_HTML, html, 'utf8');
  await renderPdfAndPreview(html);
  await verifyOutputs();
  console.log('Klaar! Vector PDF:', OUTPUT_PDF);
  console.log('300 DPI Preview PNG:', OUTPUT_PNG);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
