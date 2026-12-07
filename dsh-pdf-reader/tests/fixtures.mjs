/**
 * PDF fixtures for the pdf-reader tests.
 *
 * Every file is generated in memory, so the repository carries no binary blobs and a
 * fixture can be regenerated from this source at any time. The builder writes a
 * classic xref table: the reader ignores it, but a structurally valid file stays
 * usable by other extractors when a fix needs cross-checking against pdfjs.
 */

/**
 * Serialize objects into a PDF with a classic xref table.
 * @param {Array<{ num: number, dict: string, data?: Buffer }>} objects
 *   Objects in file order. `dict` is the text between `N 0 obj` and the optional
 *   stream; `data` becomes the stream body when present.
 * @param {{ trailerDict?: string }} [options] Extra trailer keys, e.g. `/Encrypt 9 0 R`.
 * @returns {Buffer}
 */
export function buildPdf(objects, { trailerDict = '' } = {}) {
  const size = Math.max(...objects.map((entry) => entry.num)) + 1
  const offsets = new Map()
  const chunks = [Buffer.from('%PDF-1.7\n', 'latin1')]
  let position = chunks[0].length

  for (const { num, dict, data } of objects) {
    offsets.set(num, position)
    const parts = [
      Buffer.from(`${num} 0 obj\n${dict}`, 'latin1'),
      data ? Buffer.from('\nstream\n', 'latin1') : Buffer.alloc(0),
      data ?? Buffer.alloc(0),
      data ? Buffer.from('\nendstream', 'latin1') : Buffer.alloc(0),
      Buffer.from('\nendobj\n', 'latin1'),
    ]
    for (const part of parts) {
      chunks.push(part)
      position += part.length
    }
  }

  const xrefStart = position
  let xref = `xref\n0 ${size}\n0000000000 65535 f \n`
  for (let num = 1; num < size; num += 1) {
    const offset = offsets.get(num)
    xref += offset === undefined
      ? '0000000000 65535 f \n'
      : `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<</Size ${size}/Root 1 0 R${trailerDict}>>\nstartxref\n${xrefStart}\n%%EOF\n`
  chunks.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(chunks)
}

/** Escape a PDF literal string body. */
function escapeLiteral(text) {
  return text.replace(/[\\()]/g, (char) => `\\${char}`)
}

/**
 * Content-stream operators drawing one line per array entry with a WinAnsi font.
 * @param {string[]} lines
 * @param {{ font?: string, size?: number, top?: number }} [options]
 * @returns {string[]}
 */
function textOperators(lines, { font = 'F1', size = 12, top = 720 } = {}) {
  return lines.map((line, index) =>
    `BT /${font} ${size} Tf 1 0 0 1 72 ${top - index * 20} Tm (${escapeLiteral(line)}) Tj ET`)
}

/**
 * Build the glyph-code assignment and ToUnicode CMap for a string.
 *
 * Codes are deliberately unrelated to the characters they draw — a subset font does
 * the same — so the text only reads correctly when the reader honours the CMap. Each
 * distinct character gets its own code, declared with `bfchar`, which is how subset
 * fonts namespace their glyphs.
 * @param {string} text
 * @returns {{ hex: string, cmap: Buffer }}
 */
export function identityH(text) {
  const distinct = [...new Set([...text])]
  const codeFor = new Map(distinct.map((char, index) => [char, 0x0100 + index * 0x0131]))
  const hex = [...text].map((char) => codeFor.get(char).toString(16).padStart(4, '0')).join(' ')
  const entries = [...codeFor].map(([char, code]) =>
    `<${code.toString(16).padStart(4, '0')}> <${char.codePointAt(0).toString(16).padStart(4, '0')}>`)
  const blocks = []
  for (let index = 0; index < entries.length; index += 100) {
    const slice = entries.slice(index, index + 100)
    blocks.push(`${slice.length} beginbfchar`, ...slice, 'endbfchar')
  }
  const cmap = Buffer.from([
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /PDFReader-Test-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...blocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
    '',
  ].join('\n'), 'latin1')
  return { hex, cmap }
}

/** Two pages of plain WinAnsi text: the baseline every reader supports. */
export function simplePdf() {
  const first = Buffer.from(textOperators(['Hello from page one.', 'Second line of page one.']).join('\n'), 'latin1')
  const second = Buffer.from(textOperators(['Page two lives here.']).join('\n'), 'latin1')
  return buildPdf([
    { num: 1, dict: '<</Type/Catalog/Pages 2 0 R>>' },
    { num: 2, dict: '<</Type/Pages/Count 2/Kids[3 0 R 4 0 R]>>' },
    { num: 3, dict: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 6 0 R>>>>/Contents 5 0 R>>' },
    { num: 4, dict: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 6 0 R>>>>/Contents 7 0 R>>' },
    { num: 5, dict: `<</Length ${first.length}>>`, data: first },
    { num: 6, dict: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
    { num: 7, dict: `<</Length ${second.length}>>`, data: second },
  ])
}

/**
 * One page whose text uses an Identity-H CID font with a ToUnicode CMap, the shape
 * Chrome, Word, and most modern generators produce.
 * @param {string} text
 */
export function identityHPdf(text) {
  const { hex, cmap } = identityH(text)
  const content = Buffer.from(`BT /F1 12 Tf 72 720 Td <${hex}> Tj ET`, 'latin1')
  return buildPdf([
    { num: 1, dict: '<</Type/Catalog/Pages 2 0 R>>' },
    { num: 2, dict: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { num: 3, dict: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>' },
    { num: 4, dict: `<</Length ${content.length}>>`, data: content },
    { num: 5, dict: '<</Type/Font/Subtype/Type0/BaseFont/AAAAAA+Helvetica/Encoding/Identity-H/DescendantFonts[6 0 R]/ToUnicode 7 0 R>>' },
    { num: 6, dict: '<</Type/Font/Subtype/CIDFontType2/BaseFont/AAAAAA+Helvetica/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000>>' },
    { num: 7, dict: `<</Length ${cmap.length}>>`, data: cmap },
  ])
}

/** One page whose word gaps are kern adjustments inside a TJ array, as Word writes them. */
export function kerningPdf() {
  const content = Buffer.from(
    'BT /F1 12 Tf 72 720 Td [(Hello) -300 (World) -300 (again)] TJ ET',
    'latin1',
  )
  return buildPdf([
    { num: 1, dict: '<</Type/Catalog/Pages 2 0 R>>' },
    { num: 2, dict: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { num: 3, dict: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>' },
    { num: 4, dict: `<</Length ${content.length}>>`, data: content },
    { num: 5, dict: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
  ])
}

/**
 * One page whose page dict lives inside a compressed object stream, as PDF 1.5+
 * writers normally produce. Per the spec an object stream cannot hold stream
 * objects, so the page's content stream stays a top-level object.
 * @param {string} text
 */
export function objStmPdf(text) {
  const content = Buffer.from(`BT /F1 12 Tf 72 720 Td (${escapeLiteral(text)}) Tj ET`, 'latin1')
  const members = [
    [3, '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 6 0 R>>>>/Contents 5 0 R>>'],
  ]
  let header = ''
  let payload = ''
  for (const [num, body] of members) {
    header += `${num} ${payload.length} `
    payload += `${body}\n`
  }
  const raw = Buffer.from(header + payload, 'latin1')
  return buildPdf([
    { num: 1, dict: '<</Type/Catalog/Pages 2 0 R>>' },
    { num: 2, dict: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { num: 4, dict: `<</Type/ObjStm/N ${members.length}/First ${header.length}/Length ${raw.length}>>`, data: raw },
    { num: 5, dict: `<</Length ${content.length}>>`, data: content },
    { num: 6, dict: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
  ])
}

/**
 * One page holding a two-character text run, to pin the "short pages still count"
 * rule.
 * @param {string} [text]
 */
export function shortTextPdf(text = 'Hi') {
  const content = Buffer.from(`BT /F1 12 Tf 72 720 Td (${escapeLiteral(text)}) Tj ET`, 'latin1')
  return buildPdf([
    { num: 1, dict: '<</Type/Catalog/Pages 2 0 R>>' },
    { num: 2, dict: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { num: 3, dict: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>' },
    { num: 4, dict: `<</Length ${content.length}>>`, data: content },
    { num: 5, dict: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
  ])
}

/** Deterministic pseudo-random bytes, standing in for an encrypted stream body. */
function noise(length, seed = 7) {
  const out = Buffer.alloc(length)
  let state = seed
  for (let index = 0; index < length; index += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    out[index] = (state >> 16) & 0xff
  }
  return out
}

/**
 * A PDF whose streams cannot be read without the password: `/Encrypt` is declared in
 * the trailer and the content stream is ciphertext, the shape vendor manuals use.
 */
export function encryptedPdf() {
  const encrypted = noise(4096)
  return buildPdf([
    { num: 1, dict: '<</Type/Catalog/Pages 2 0 R>>' },
    { num: 2, dict: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { num: 3, dict: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>' },
    { num: 4, dict: `<</Length ${encrypted.length}>>`, data: encrypted },
    { num: 5, dict: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
    { num: 9, dict: '<</Filter/Standard/V 1/R 2/O<0000000000000000000000000000000000000000000000000000000000000000>/U<0000000000000000000000000000000000000000000000000000000000000000>/P -44>>' },
  ], { trailerDict: '/Encrypt 9 0 R' })
}

/**
 * A PDF sealed by a security handler other than the standard one, which this reader
 * must name in its error rather than treat as text.
 */
export function unsupportedHandlerPdf() {
  const content = Buffer.from('BT /F1 12 Tf 72 720 Td (Not readable here.) Tj ET', 'latin1')
  return buildPdf([
    { num: 1, dict: '<</Type/Catalog/Pages 2 0 R>>' },
    { num: 2, dict: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { num: 3, dict: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>' },
    { num: 4, dict: `<</Length ${content.length}>>`, data: content },
    { num: 5, dict: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
    { num: 9, dict: '<</Filter/Adobe.PubSec/SubFilter/adbe.pkcs7.s5/V 4/R 4/Length 128>>' },
  ], { trailerDict: '/Encrypt 9 0 R' })
}

/** A page that draws only an image: there is no text to extract. */
export function imageOnlyPdf() {
  const content = Buffer.from('q 612 0 0 792 0 0 cm /Im1 Do Q', 'latin1')
  return buildPdf([
    { num: 1, dict: '<</Type/Catalog/Pages 2 0 R>>' },
    { num: 2, dict: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { num: 3, dict: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</XObject<</Im1 5 0 R>>>>/Contents 4 0 R>>' },
    { num: 4, dict: `<</Length ${content.length}>>`, data: content },
    { num: 5, dict: '<</Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Length 1>>', data: Buffer.from([0x00]) },
  ])
}

/**
 * One page that draws its text inside a form XObject, with the font declared only in
 * the form's own resources — the shape headers and watermarks use.
 * @param {string} text
 */
export function formXObjectPdf(text) {
  const pageContent = Buffer.from('q /Fm1 Do Q', 'latin1')
  const formContent = Buffer.from(`BT /F1 12 Tf 72 720 Td (${escapeLiteral(text)}) Tj ET`, 'latin1')
  return buildPdf([
    { num: 1, dict: '<</Type/Catalog/Pages 2 0 R>>' },
    { num: 2, dict: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
    { num: 3, dict: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</XObject<</Fm1 5 0 R>>>>/Contents 4 0 R>>' },
    { num: 4, dict: `<</Length ${pageContent.length}>>`, data: pageContent },
    { num: 5, dict: `<</Type/XObject/Subtype/Form/BBox[0 0 612 792]/Resources<</Font<</F1 6 0 R>>>>/Length ${formContent.length}>>`, data: formContent },
    { num: 6, dict: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
  ])
}
