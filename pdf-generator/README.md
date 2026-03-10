# Hebrew–English PDF Generator

Generates a bilingual vocabulary PDF using **jsPDF** and the **Noto Sans Hebrew** font.

## Quick start

```bash
npm install
npm run setup     # downloads the Hebrew font (~300 KB)
npm run generate  # creates hebrew-english.pdf
```

Or run both steps at once:

```bash
npm start
```

## Output

`hebrew-english.pdf` — an A4 document with 20 word pairs across 4 categories:

| Category    | Words |
|-------------|-------|
| Greetings   | שָׁלוֹם, תּוֹדָה, … |
| Numbers     | אֶחָד, שְׁנַיִם, … |
| Nature      | שֶׁמֶשׁ, יָרֵחַ, … |
| Everyday    | בַּיִת, סֵפֶר, … |

Each row shows:

```
English     | Transliteration | עִבְרִית
```

## How it works

1. **`setup.js`** — downloads `NotoSansHebrew-Regular.ttf` from the official
   [notofonts/hebrew](https://github.com/notofonts/hebrew) repository into
   `./fonts/`.

2. **`generate-pdf.js`** — loads jsPDF, embeds the TTF as a base-64 string,
   then renders:
   - A coloured page header with a Hebrew subtitle
   - Category banners with zebra-striped word rows
   - Hebrew text right-aligned, English left-aligned
   - A footer with font attribution

## Adding more words

Edit the `wordPairs` array in `generate-pdf.js`:

```js
{ hebrew: 'כֶּלֶב', transliteration: 'Kelev', english: 'Dog', category: 'Everyday' },
```

## License

MIT. Noto Sans Hebrew is released under the SIL Open Font License 1.1.
