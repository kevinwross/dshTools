/**
 * Host plugin: the `pdf-reader` tool.
 *
 * Extracts the text of a PDF file, page by page, on the machine that runs the
 * Agent. Dependency-free plain ESM: FlateDecode streams are inflated with the
 * built-in node:zlib, and content-stream text-showing operators (Tj / TJ / ' / ")
 * are decoded directly. No scanner/OCR, no external tools, no build step.
 *
 * Limits (by design): text inside images or scanned pages is not extracted;
 * fonts that carry no ToUnicode mapping may produce garbled glyphs; page order
 * follows PDF object order, which is the normal order for office-generated PDFs.
 */

import { readFile } from 'node:fs/promises'
import { inflateSync, inflateRawSync } from 'node:zlib'
import { resolve } from 'node:path'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'pdf-reader'

/** Register only once the global tool registry exists. */
export const inject = ['tools']

const MAX_FILE_BYTES = 48 * 1024 * 1024
const MAX_TOTAL_CHARS = 150_000

const description = 'Extract the text of a PDF file on the machine that hosts the agent. '
  + 'Returns the text page by page (1-based), so it can be read, quoted, or searched without '
  + 'rendering images. Use it for documentation, manuals, reports, and papers. It is not '
  + 'OCR: text that exists only inside scanned images is not extracted, and unusual custom '
  + 'font encodings may garble some characters.'

/** CP1252 specials commonly left in WinAnsi text (0x80–0x9F range). */
const CP1252 = {
  0x80: '\u20ac', 0x82: '\u201a', 0x83: '\u0192', 0x84: '\u201e', 0x85: '\u2026',
  0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02c6', 0x89: '\u2030', 0x8a: '\u0160',
  0x8b: '\u2039', 0x8c: '\u0152', 0x8e: '\u017d', 0x91: '\u2018', 0x92: '\u2019',
  0x93: '\u201c', 0x94: '\u201d', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02dc', 0x99: '\u2122', 0x9a: '\u0161', 0x9b: '\u203a', 0x9c: '\u0153',
  0x9e: '\u017e', 0x9f: '\u0178',
}

/** Normalize WinAnsi leftovers and drop stray control characters. */
function sanitize(text) {
  return text
    .replace(/[\u0080-\u009f]/g, (ch) => CP1252[ch.charCodeAt(0)] ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
}

/** Inflate a PDF stream body, tolerating wrapped or raw deflate. */
function inflate(data) {
  for (const attempt of [inflateSync, inflateRawSync]) {
    try {
      return attempt(data)
    } catch {
      // try the next variant
    }
  }
  return null
}

/** Latin-1 view: byte-preserving, so binary PDF data can be sliced with strings. */
function latin1(buffer) {
  return buffer.toString('latin1')
}

/** True when the stream dictionary declares a Flate filter. */
function isFlate(dict) {
  return /\/Filter\s*(\[[^\]]*\]|\/(FlateDecode|Fl)\b)/.test(dict)
}

/** Locate the stream body of an object body string; returns inflated bytes or null. */
function streamBytes(body) {
  const streamAt = body.indexOf('stream')
  if (streamAt < 0) return null
  const dict = body.slice(0, streamAt)
  let start = streamAt + 'stream'.length
  if (body[start] === '\r') start += 1
  if (body[start] === '\n') start += 1
  const end = body.indexOf('endstream', start)
  if (end < 0) return null
  const raw = latin1(body.slice(start, end)).replace(/\r?\n$/, '')
  const bytes = Buffer.from(raw, 'latin1')
  if (dict.includes('/Filter')) return isFlate(dict) ? inflate(bytes) : null
  return bytes
}

/** Decode a literal or hex string token captured by the content scanner. */
function decodeHex(hex) {
  const clean = hex.replace(/\s+/g, '')
  if (clean.length % 2 !== 0) return ''
  const bytes = Buffer.from(clean, 'hex')
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return latin1(bytes.subarray(2)).match(/.{1,2}/g)
      ?.map((pair) => String.fromCharCode(parseInt(pair, 16)))
      .join('') ?? ''
  }
  return latin1(bytes)
}

/**
 * Scan one content stream and return the text it draws, inserting line breaks
 * at text-positioning operators.
 */
function extractText(content) {
  let out = ''
  let pending = ''
  let lineHasText = false
  const newline = () => {
    if (lineHasText) {
      out += '\n'
      lineHasText = false
    }
  }
  const flush = () => {
    if (pending) {
      out += pending
      lineHasText = lineHasText || pending.trim().length > 0
      pending = ''
    }
  }
  const n = content.length
  let i = 0
  while (i < n) {
    const c = content[i]
    if (c === '%') {
      while (i < n && content[i] !== '\n' && content[i] !== '\r') i += 1
      continue
    }
    if (c === '(') {
      let depth = 1
      let j = i + 1
      let buf = ''
      while (j < n && depth > 0) {
        const ch = content[j]
        if (ch === '\\') {
          const e = content[j + 1]
          j += 2
          if (e === 'n') buf += '\n'
          else if (e === 'r') buf += '\r'
          else if (e === 't') buf += '\t'
          else if (e === 'b') buf += '\b'
          else if (e === 'f') buf += '\f'
          else if (e === '\r' || e === '\n') {
            if (e === '\r' && content[j] === '\n') j += 1
          } else if (e === '(' || e === ')' || e === '\\') buf += e
          else if (e >= '0' && e <= '7') {
            let oct = e
            while (j < n && oct.length < 3 && content[j] >= '0' && content[j] <= '7') {
              oct += content[j]
              j += 1
            }
            buf += String.fromCharCode(parseInt(oct, 8))
          } else buf += e
          continue
        }
        if (ch === '(') {
          depth += 1
          buf += ch
          j += 1
          continue
        }
        if (ch === ')') {
          depth -= 1
          j += 1
          if (depth === 0) break
          buf += ch
          continue
        }
        buf += ch
        j += 1
      }
      pending += buf
      i = j
      continue
    }
    if (c === '<' && content[i + 1] !== '<') {
      let j = i + 1
      let hex = ''
      while (j < n && content[j] !== '>') {
        hex += content[j]
        j += 1
      }
      pending += decodeHex(hex)
      i = j + 1
      continue
    }
    if (c === '<' || c === '>') {
      i += 1
      continue
    }
    if (/[A-Za-z'"*]/.test(c)) {
      let j = i
      let op = ''
      while (j < n && /[A-Za-z'"*]/.test(content[j])) {
        op += content[j]
        j += 1
      }
      i = j
      if (op === 'Tj' || op === 'TJ') {
        flush()
      } else if (op === "'" || op === '"') {
        newline()
        flush()
      } else if (op === 'Td' || op === 'TD' || op === 'Tm' || op === 'T*' || op === 'ET') {
        newline()
      } else if (op === 'BT') {
        newline()
      }
      continue
    }
    if (c === '-' || c === '+' || (c >= '0' && c <= '9') || c === '.') {
      let j = i
      while (j < n && /[-+0-9.eE]/.test(content[j])) j += 1
      i = j
      continue
    }
    if (c === '/') {
      let j = i + 1
      while (j < n && !/[\s()<>\[\]{}\/%]/.test(content[j])) j += 1
      i = j
      continue
    }
    i += 1
  }
  flush()
  return sanitize(out).trim()
}

/** Cheap plausibility filter: is this stream a text-bearing content stream? */
function looksLikeText(bytes) {
  if (!bytes || bytes.length === 0) return false
  const s = latin1(bytes)
  if (!/\bBT\b/.test(s) || !/(Tj|TJ)/.test(s)) return false
  const text = extractText(s)
  if (text.length < 20) return false
  const printable = text.replace(/[^\x20-\x7e\xa0-\xff]/g, '').length
  return printable / text.length > 0.85
}

/** Parse the cross-reference-free object map of a PDF. */
function parseObjects(src) {
  const objects = new Map()
  const order = []
  const re = /(\d+)\s+(\d+)\s+obj\b/gu
  let m = re.exec(src)
  while (m) {
    const num = Number(m[1])
    const end = src.indexOf('endobj', m.index + m[0].length)
    if (end < 0) {
      m = re.exec(src)
      continue
    }
    objects.set(num, src.slice(m.index + m[0].length, end))
    order.push(num)
    m = re.exec(src)
  }
  return { objects, order }
}

/** Extract a page's text from its /Contents reference(s). */
function pageText(body, objects) {
  let text = ''
  const single = body.match(/\/Contents\s+(\d+)\s+\d+\s+R/u)
  const many = body.match(/\/Contents\s*\[([^\]]*)\]/u)
  const refs = []
  if (many) {
    const rr = /(\d+)\s+\d+\s+R/gu
    let r = rr.exec(many[1])
    while (r) {
      refs.push(Number(r[1]))
      r = rr.exec(many[1])
    }
  } else if (single) {
    refs.push(Number(single[1]))
  }
  for (const ref of refs) {
    const content = objects.get(ref)
    if (!content) continue
    const bytes = streamBytes(content)
    if (looksLikeText(bytes)) text += extractText(latin1(bytes)) + '\n'
  }
  return text
}

/** Pages inside an object stream (compressed object metadata). */
function pagesFromObjStm(body) {
  const bytes = streamBytes(body)
  if (!bytes) return []
  const dict = body.slice(0, body.indexOf('stream'))
  const n = Number((dict.match(/\/N\s+(\d+)/u) ?? [])[1] ?? 0)
  const first = Number((dict.match(/\/First\s+(\d+)/u) ?? [])[1] ?? 0)
  if (!n || !first) return []
  const os = latin1(bytes)
  const tokens = os.slice(0, first).trim().split(/\s+/u)
  const pairs = []
  for (let i = 0; i + 1 < tokens.length && pairs.length < n; i += 2) {
    pairs.push({ num: Number(tokens[i]), off: Number(tokens[i + 1]) })
  }
  const pages = []
  for (let i = 0; i < pairs.length; i += 1) {
    const start = first + pairs[i].off
    const end = i + 1 < pairs.length ? first + pairs[i + 1].off : os.length
    const member = os.slice(start, end)
    if (/\/Type\s*\/Page\b(?!s)/u.test(member)) pages.push({ num: pairs[i].num, body: member })
  }
  return pages
}

/** Extract every page's text; falls back to a single blob for odd files. */
function extractPages(src) {
  const { objects, order } = parseObjects(src)
  const pages = []
  for (const num of order) {
    const body = objects.get(num)
    if (!body || !/\/Type\s*\/Page\b(?!s)/u.test(body)) continue
    pages.push({ num, text: pageText(body, objects) })
  }
  if (pages.length === 0) {
    for (const num of order) {
      const body = objects.get(num)
      if (!body || !/\/Type\s*\/ObjStm/u.test(body)) continue
      for (const p of pagesFromObjStm(body)) {
        pages.push({ num: p.num, text: pageText(p.body, objects) })
      }
    }
  }
  if (pages.length === 0) {
    // Last resort: no page tree found; collect text of every text stream.
    let text = ''
    for (const num of order) {
      const body = objects.get(num)
      if (!body) continue
      const bytes = streamBytes(body)
      if (looksLikeText(bytes)) text += extractText(latin1(bytes)) + '\n'
    }
    return text.trim() ? [{ page: 1, text: text.trim() }] : []
  }
  const withText = pages
    .map((p, index) => ({ page: index + 1, text: p.text.trim() }))
    .filter((p) => p.text.length > 0)
  return withText
}

/** Read and extract a PDF file. */
async function readPdf(path) {
  const buffer = await readFile(path)
  if (buffer.length > MAX_FILE_BYTES) {
    throw new Error(`PDF is larger than the ${MAX_FILE_BYTES} byte limit: ${path}`)
  }
  if (latin1(buffer.slice(0, 5)) !== '%PDF-') {
    throw new Error(`Not a PDF file (missing %PDF- header): ${path}`)
  }
  const pages = extractPages(latin1(buffer))
  if (pages.length === 0) {
    throw new Error('No extractable text found (scanned or image-only PDF?)')
  }
  let total = 0
  const kept = []
  let truncated = false
  for (const page of pages) {
    if (total + page.text.length > MAX_TOTAL_CHARS) {
      const room = Math.max(0, MAX_TOTAL_CHARS - total)
      if (room > 0) kept.push({ page: page.page, text: page.text.slice(0, room) })
      truncated = true
      break
    }
    total += page.text.length
    kept.push(page)
  }
  return {
    pageCount: pages.length,
    pages: kept,
    truncated,
  }
}

/** Raw registry definition; exported so the extractor can be tested offline. */
export const definition = {
  name: 'pdf-reader',
  description,
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: {
      input: {
        type: 'string',
        description: 'Path to the PDF file to read; relative paths resolve against the process working directory.',
      },
      pages: {
        type: 'array',
        description: 'Optional 1-based page numbers to return; omit for every page that contains text.',
        items: { type: 'integer', minimum: 1 },
      },
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['pageCount', 'pages', 'truncated'],
      properties: {
        pageCount: {
          type: 'integer',
          description: 'Number of pages that contain extractable text.',
        },
        pages: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['page', 'text'],
            properties: {
              page: { type: 'integer', description: '1-based page number.' },
              text: { type: 'string', description: 'Extracted text of that page.' },
            },
          },
        },
        truncated: {
          type: 'boolean',
          description: 'True when the total text was cut at the size limit.',
        },
      },
    },
    render: (_args, value) => {
      const blocks = []
      for (const page of value.pages) {
        blocks.push({ type: 'text', text: `--- Page ${page.page} ---\n${page.text}` })
      }
      if (value.truncated) {
        blocks.push({ type: 'text', text: '(truncated at the size limit)' })
      }
      return blocks
    },
  },
  isConcurrencySafe: () => true,
  execute(args) {
    const abs = resolve(args.input)
    const limit = Array.isArray(args.pages) ? new Set(args.pages) : null
    return readPdf(abs).then((result) => {
      if (!limit) return result
      const pages = result.pages.filter((p) => limit.has(p.page))
      return { ...result, pages }
    })
  },
}

/**
 * Register the tool for the lifetime of this plugin row.
 * @param ctx - host context; the registration is removed when the row unloads.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(definition), 'pdf-reader tool')
}
