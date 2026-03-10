/**
 * generate-pdf.js
 * Generates a bilingual Hebrew–English vocabulary PDF using jsPDF.
 *
 * Usage:
 *   node setup.js          # download font (once)
 *   node generate-pdf.js   # create hebrew-english.pdf
 */

const { jsPDF } = require('jspdf');
const fs = require('fs');
const path = require('path');

// ── Word data ────────────────────────────────────────────────────────────────
// Each entry: { hebrew, transliteration, english, category }
const wordPairs = [
  // Greetings
  { hebrew: 'שָׁלוֹם',   transliteration: 'Shalom',      english: 'Hello / Peace',    category: 'Greetings' },
  { hebrew: 'בֹּקֶר טוֹב', transliteration: "Boker tov",   english: 'Good morning',     category: 'Greetings' },
  { hebrew: 'לַיְלָה טוֹב', transliteration: 'Laila tov',   english: 'Good night',       category: 'Greetings' },
  { hebrew: 'תּוֹדָה',    transliteration: 'Todah',       english: 'Thank you',         category: 'Greetings' },
  { hebrew: 'בְּבַקָּשָׁה', transliteration: "Bevakasha",   english: 'Please / You\'re welcome', category: 'Greetings' },

  // Numbers
  { hebrew: 'אֶחָד',     transliteration: 'Echad',       english: 'One',               category: 'Numbers' },
  { hebrew: 'שְׁנַיִם',   transliteration: 'Shnayim',     english: 'Two',               category: 'Numbers' },
  { hebrew: 'שָׁלוֹשׁ',   transliteration: 'Shalosh',     english: 'Three',             category: 'Numbers' },
  { hebrew: 'אַרְבַּע',   transliteration: 'Arba',        english: 'Four',              category: 'Numbers' },
  { hebrew: 'חָמֵשׁ',     transliteration: 'Chamesh',     english: 'Five',              category: 'Numbers' },

  // Nature
  { hebrew: 'שֶׁמֶשׁ',    transliteration: 'Shemesh',     english: 'Sun',               category: 'Nature' },
  { hebrew: 'יָרֵחַ',    transliteration: 'Yareach',     english: 'Moon',              category: 'Nature' },
  { hebrew: 'כּוֹכָב',   transliteration: 'Kochav',      english: 'Star',              category: 'Nature' },
  { hebrew: 'מַיִם',     transliteration: 'Mayim',       english: 'Water',             category: 'Nature' },
  { hebrew: 'אֵשׁ',      transliteration: 'Esh',         english: 'Fire',              category: 'Nature' },

  // Home & everyday
  { hebrew: 'בַּיִת',    transliteration: 'Bayit',       english: 'House',             category: 'Everyday' },
  { hebrew: 'סֵפֶר',     transliteration: 'Sefer',       english: 'Book',              category: 'Everyday' },
  { hebrew: 'לֶחֶם',     transliteration: 'Lechem',      english: 'Bread',             category: 'Everyday' },
  { hebrew: 'כֶּלֶב',    transliteration: 'Kelev',       english: 'Dog',               category: 'Everyday' },
  { hebrew: 'חָתוּל',    transliteration: 'Chatul',      english: 'Cat',               category: 'Everyday' },
];

// ── Colours ──────────────────────────────────────────────────────────────────
const COLORS = {
  primary:      [30,  90, 160],   // deep blue
  accent:       [200, 30,  60],   // crimson (for Hebrew)
  headerBg:     [30,  90, 160],
  headerText:   [255, 255, 255],
  rowEven:      [240, 244, 252],
  rowOdd:       [255, 255, 255],
  categoryBg:   [220, 235, 255],
  categoryText: [30,  60, 120],
  border:       [180, 195, 220],
  footerText:   [140, 140, 140],
  dark:         [30,  30,  30],
  mid:          [90,  90,  90],
};

// ── Layout constants (mm) ────────────────────────────────────────────────────
const PAGE_W = 210;
const PAGE_H = 297;
const MARGIN = 15;
const CONTENT_W = PAGE_W - MARGIN * 2;
const ROW_H = 11;
const CAT_H = 8;

// Column x-positions and widths
const COL = {
  english:         { x: MARGIN,       w: 62 },
  transliteration: { x: MARGIN + 65,  w: 62 },
  hebrew:          { x: MARGIN + 130, w: 50 },   // right-aligned inside this cell
};

// ── Helpers ──────────────────────────────────────────────────────────────────
function setColor(doc, color, target = 'text') {
  if (target === 'fill')       doc.setFillColor(...color);
  else if (target === 'draw')  doc.setDrawColor(...color);
  else                         doc.setTextColor(...color);
}

function drawRect(doc, x, y, w, h, color) {
  setColor(doc, color, 'fill');
  doc.rect(x, y, w, h, 'F');
}

function hLine(doc, y, color = COLORS.border) {
  setColor(doc, color, 'draw');
  doc.setLineWidth(0.2);
  doc.line(MARGIN, y, PAGE_W - MARGIN, y);
}

// ── Main ─────────────────────────────────────────────────────────────────────
function generatePDF() {
  const FONT_FILE = path.join(__dirname, 'fonts', 'NotoSansHebrew-Regular.ttf');

  if (!fs.existsSync(FONT_FILE)) {
    console.error('Error: Hebrew font not found. Please run:  node setup.js');
    process.exit(1);
  }

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

  // ── Embed Hebrew font ──
  const fontBase64 = fs.readFileSync(FONT_FILE).toString('base64');
  doc.addFileToVFS('NotoSansHebrew-Regular.ttf', fontBase64);
  doc.addFont('NotoSansHebrew-Regular.ttf', 'NotoSansHebrew', 'normal');

  // ── Page header ──
  drawRect(doc, 0, 0, PAGE_W, 40, COLORS.primary);

  // Title
  setColor(doc, COLORS.headerText);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(22);
  doc.text('Hebrew – English', PAGE_W / 2, 16, { align: 'center' });

  doc.setFontSize(13);
  doc.setFont('helvetica', 'normal');
  doc.text('Vocabulary Reference', PAGE_W / 2, 25, { align: 'center' });

  // Decorative Hebrew subtitle rendered with the Hebrew font
  doc.setFont('NotoSansHebrew', 'normal');
  doc.setFontSize(11);
  setColor(doc, [180, 210, 255]);
  doc.text('מילון עִברִי–אַנגְלִי', PAGE_W / 2, 34, { align: 'center' });

  // ── Column header row ──
  const headerY = 42;
  drawRect(doc, MARGIN, headerY, CONTENT_W, 9, COLORS.headerBg);

  setColor(doc, COLORS.headerText);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);

  doc.text('English', COL.english.x + 2, headerY + 6);
  doc.text('Transliteration', COL.transliteration.x + 2, headerY + 6);
  // Right-align "Hebrew" label inside Hebrew column
  doc.text('עִבְרִית  Hebrew', PAGE_W - MARGIN - 2, headerY + 6, { align: 'right' });

  // ── Word rows ──
  let y = headerY + 9;
  let globalRowIndex = 0;
  let lastCategory = null;

  for (const pair of wordPairs) {
    // Category banner
    if (pair.category !== lastCategory) {
      drawRect(doc, MARGIN, y, CONTENT_W, CAT_H, COLORS.categoryBg);
      setColor(doc, COLORS.categoryText);
      doc.setFont('helvetica', 'bolditalic');
      doc.setFontSize(9);
      doc.text(`◈  ${pair.category}`, MARGIN + 3, y + 5.5);
      hLine(doc, y + CAT_H, COLORS.primary);
      y += CAT_H;
      lastCategory = pair.category;
    }

    // Row background (zebra stripe)
    const rowBg = globalRowIndex % 2 === 0 ? COLORS.rowEven : COLORS.rowOdd;
    drawRect(doc, MARGIN, y, CONTENT_W, ROW_H, rowBg);

    // English
    setColor(doc, COLORS.dark);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.text(pair.english, COL.english.x + 2, y + 7.2);

    // Transliteration (italic, grey)
    setColor(doc, COLORS.mid);
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(10);
    doc.text(pair.transliteration, COL.transliteration.x + 2, y + 7.2);

    // Hebrew – use NotoSansHebrew, right-aligned, coloured
    setColor(doc, COLORS.accent);
    doc.setFont('NotoSansHebrew', 'normal');
    doc.setFontSize(12);
    doc.text(pair.hebrew, PAGE_W - MARGIN - 2, y + 7.5, { align: 'right' });

    hLine(doc, y + ROW_H);
    y += ROW_H;
    globalRowIndex++;
  }

  // ── Closing decorative bar ──
  drawRect(doc, MARGIN, y + 4, CONTENT_W, 1.5, COLORS.primary);

  // ── Footer ──
  const footerY = PAGE_H - 10;
  setColor(doc, COLORS.footerText);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.text(
    'Generated with jsPDF  |  Hebrew font: Noto Sans Hebrew (SIL Open Font License)',
    PAGE_W / 2, footerY, { align: 'center' }
  );

  // Page number
  doc.text('1', PAGE_W - MARGIN, footerY, { align: 'right' });

  // ── Save ──
  const outputPath = path.join(__dirname, 'hebrew-english.pdf');
  fs.writeFileSync(outputPath, Buffer.from(doc.output('arraybuffer')));
  console.log('✓ PDF created:', outputPath);
}

generatePDF();
