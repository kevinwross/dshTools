/**
 * Host plugin: the `pdf-reader` tool.
 *
 * Extracts the text of a PDF file, page by page, on the machine that runs the
 * Agent. Dependency-free plain ESM: streams are inflated with the built-in
 * node:zlib, text is decoded through each font's ToUnicode CMap when the file
 * carries one, and content-stream text-showing operators (Tj / TJ / ' / ") are
 * executed against the page's font resources.
 *
 * Limits (by design): text inside images is not extracted, and a font with no
 * ToUnicode map and no simple one-byte encoding cannot be decoded — its glyphs
 * come back as U+FFFD, and a page made only of those is reported as having no
 * text rather than returning invented characters.
 */

import { inflateSync, inflateRawSync } from 'node:zlib'
import { readFile } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'pdf-reader'

/** Register only once the global tool registry exists. */
export const inject = ['tools']

const MAX_FILE_BYTES = 48 * 1024 * 1024
const MAX_TOTAL_CHARS = 150_000
const MAX_FORM_DEPTH = 8
/** TJ adjustment, in thousandths of an em, that reads as a word gap rather than kerning. */
const SPACE_KERN = -140
/** Share of U+FFFD above which a page is treated as undecodable rather than text. */
const MAX_REPLACEMENT_SHARE = 0.3

const description = 'Extract the text of a PDF file on the machine that hosts the agent. '
  + 'Returns the text page by page (1-based), so it can be read, quoted, or searched without '
  + 'rendering images. Use it for documentation, manuals, reports, and papers. It is not '
  + 'OCR: text inside images is not extracted. Characters a font cannot map through its '
  + 'ToUnicode table come back as U+FFFD instead of guessed text.'

/** CP1252 replacements for bytes 0x80–0x9F in simple-font text. */
const CP1252 = {
  0x80: '\u20ac', 0x82: '\u201a', 0x83: '\u0192', 0x84: '\u201e', 0x85: '\u2026',
  0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02c6', 0x89: '\u2030', 0x8a: '\u0160',
  0x8b: '\u2039', 0x8c: '\u0152', 0x8e: '\u017d', 0x91: '\u2018', 0x92: '\u2019',
  0x93: '\u201c', 0x94: '\u201d', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02dc', 0x99: '\u2122', 0x9a: '\u0161', 0x9b: '\u203a', 0x9c: '\u0153',
  0x9e: '\u017e', 0x9f: '\u0178',
}

/** Byte-preserving view of a buffer, so binary PDF data can be handled as a string. */
function latin1(buffer) {
  return buffer.toString('latin1')
}

/** Inflate a stream body, tolerating zlib-wrapped or raw deflate. */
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

/** Decode a filter name list from a stream dictionary. */
function filterNames(dict) {
  const match = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dict)
  if (!match) return []
  return [...match[1].matchAll(/\/([A-Za-z0-9]+)/g)].map((entry) => entry[1])
}

/** Decode an ASCIIHexDecode filter body. */
function asciiHexDecode(bytes) {
  const text = latin1(bytes).replace(/[\s>].*$/s, '').replace(/\s+/g, '')
  const padded = text.length % 2 === 0 ? text : `${text}0`
  if (!/^[0-9A-Fa-f]*$/.test(padded)) return null
  return Buffer.from(padded, 'hex')
}

/**
 * Apply a stream's filters; null when a filter is not supported, so callers skip the
 * stream instead of interpreting compressed bytes as text.
 * @param {{ dict: string, data?: Buffer }} object
 * @returns {Buffer | null}
 */
function decodeStream(object) {
  if (!object?.data) return null
  let bytes = object.data
  for (const filter of filterNames(object.dict)) {
    if (filter === 'FlateDecode' || filter === 'Fl') {
      const inflated = inflate(bytes)
      if (!inflated) return null
      bytes = inflated
    } else if (filter === 'ASCIIHexDecode' || filter === 'AHx') {
      const decoded = asciiHexDecode(bytes)
      if (!decoded) return null
      bytes = decoded
    } else {
      return null
    }
  }
  return bytes
}

/** Read a stream's declared /Length, resolving an indirect reference through `byNum`. */
function declaredLength(dict, byNum) {
  const indirect = /\/Length\s+(\d+)\s+\d+\s+R/.exec(dict)
  if (indirect) {
    const target = byNum.get(Number(indirect[1]))
    const value = target ? Number.parseInt(target.dict.trim(), 10) : Number.NaN
    return Number.isFinite(value) ? value : null
  }
  const direct = /\/Length\s+(\d+)/.exec(dict)
  return direct ? Number(direct[1]) : null
}

/**
 * Parse every `N 0 obj` in the file, then expand object streams so the members they
 * carry (page dictionaries, fonts, CMaps) become resolvable like top-level objects.
 * @param {string} src file contents as a latin-1 string
 * @returns {{ objects: Map<number, { num: number, dict: string, data?: Buffer }>, order: number[] }}
 */
function parseObjects(src) {
  const records = []
  const header = /(\d+)\s+(\d+)\s+obj\b/g
  let match
  while ((match = header.exec(src)) !== null) {
    const num = Number(match[1])
    const bodyStart = match.index + match[0].length
    const streamAt = src.indexOf('stream', bodyStart)
    const endobjAt = src.indexOf('endobj', bodyStart)
    const hasStream = streamAt >= 0 && (endobjAt < 0 || streamAt < endobjAt)

    if (!hasStream) {
      const end = endobjAt < 0 ? src.length : endobjAt
      records.push({ num, dict: src.slice(bodyStart, end).trim(), hasStream: false })
      header.lastIndex = end + 'endobj'.length
      continue
    }

    const dict = src.slice(bodyStart, streamAt).trim()
    let dataStart = streamAt + 'stream'.length
    if (src[dataStart] === '\r') dataStart += 1
    if (src[dataStart] === '\n') dataStart += 1
    const endstreamAt = src.indexOf('endstream', dataStart)
    const fallbackEnd = endstreamAt < 0 ? src.length : endstreamAt
    records.push({ num, dict, hasStream: true, dataStart, fallbackEnd })
    header.lastIndex = Math.min(src.length, fallbackEnd + 'endstream'.length)
  }

  const byNum = new Map()
  for (const record of records) {
    if (!byNum.has(record.num)) byNum.set(record.num, record)
  }

  const objects = new Map()
  const order = []
  for (const record of records) {
    if (objects.has(record.num)) continue
    let data
    if (record.hasStream) {
      const length = declaredLength(record.dict, byNum)
      let end = record.fallbackEnd
      if (length !== null && length >= 0 && record.dataStart + length <= src.length) {
        const tail = src.slice(record.dataStart + length, record.dataStart + length + 16)
        if (/^\s*endstream/.test(tail)) end = record.dataStart + length
      }
      data = Buffer.from(src.slice(record.dataStart, end), 'latin1')
    }
    objects.set(record.num, { num: record.num, dict: record.dict, data })
    order.push(record.num)
  }

  for (const object of [...objects.values()]) {
    if (!/\/Type\s*\/ObjStm\b/.test(object.dict)) continue
    const bytes = decodeStream(object)
    if (!bytes) continue
    const text = latin1(bytes)
    const count = Number(/\/N\s+(\d+)/.exec(object.dict)?.[1] ?? 0)
    const first = Number(/\/First\s+(\d+)/.exec(object.dict)?.[1] ?? 0)
    if (!count || !first) continue
    const tokens = text.slice(0, first).trim().split(/\s+/)
    const members = []
    for (let index = 0; index + 1 < tokens.length && members.length < count; index += 2) {
      const num = Number(tokens[index])
      const offset = Number(tokens[index + 1])
      if (Number.isFinite(num) && Number.isFinite(offset)) members.push({ num, offset })
    }
    members.forEach((member, index) => {
      if (objects.has(member.num)) return
      const start = first + member.offset
      const end = index + 1 < members.length ? first + members[index + 1].offset : text.length
      objects.set(member.num, { num: member.num, dict: text.slice(start, end).trim(), data: undefined })
    })
  }

  return { objects, order }
}

/** True when the document declares encryption anywhere in its trailer or xref streams. */
function isEncrypted(src) {
  return /\/Encrypt\s+\d+\s+\d+\s+R/.test(src)
}

/** Extract the balanced `<<...>>` dictionary that starts at `start`. */
function balancedDict(text, start) {
  let depth = 0
  for (let index = start; index + 1 < text.length; index += 1) {
    if (text[index] === '<' && text[index + 1] === '<') {
      depth += 1
      index += 1
      continue
    }
    if (text[index] === '>' && text[index + 1] === '>') {
      depth -= 1
      index += 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return null
}

/**
 * Resolve `/Key` from a dictionary, following one indirect reference.
 * @param {string} dict
 * @param {string} key
 * @param {Map<number, { dict: string }>} objects
 * @returns {string | null} dictionary text, or null when absent
 */
function dictEntry(dict, key, objects) {
  const ref = new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`).exec(dict)
  if (ref) return objects.get(Number(ref[1]))?.dict ?? null
  const inline = new RegExp(`/${key}\\s*<<`).exec(dict)
  if (inline) return balancedDict(dict, inline.index + inline[0].length - 2)
  return null
}

/** Parse `<</F1 5 0 R/F2 6 0 R>>` into a name → object number map. */
function refMap(dict) {
  const map = new Map()
  for (const match of dict.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
    map.set(match[1], Number(match[2]))
  }
  return map
}

/** Page resources: the font and XObject maps the content stream can reference. */
function pageResources(pageDict, inherited, objects) {
  const resources = dictEntry(pageDict, 'Resources', objects) ?? inherited
  const fonts = new Map()
  const xobjects = new Map()
  if (resources) {
    const fontDict = dictEntry(resources, 'Font', objects)
    if (fontDict) for (const [key, value] of refMap(fontDict)) fonts.set(key, value)
    const xobjectDict = dictEntry(resources, 'XObject', objects)
    if (xobjectDict) for (const [key, value] of refMap(xobjectDict)) xobjects.set(key, value)
  }
  return { fonts, xobjects }
}

/** Decode a UTF-16BE destination string from a ToUnicode map. */
function hexToText(hex) {
  const padded = hex.length % 2 === 0 ? hex : `${hex}0`
  const bytes = Buffer.from(padded, 'hex')
  if (bytes.length === 0) return ''
  const swapped = Buffer.from(bytes)
  if (swapped.length % 2 === 0) {
    swapped.swap16()
    return swapped.toString('utf16le')
  }
  return String.fromCharCode(bytes[0])
}

/** Iterate the body between two CMap section markers. */
function* cmapBlocks(text, open, close) {
  let index = 0
  while (true) {
    const start = text.indexOf(open, index)
    if (start < 0) return
    const end = text.indexOf(close, start)
    if (end < 0) return
    yield text.slice(start + open.length, end)
    index = end + close.length
  }
}

/**
 * Parse a ToUnicode CMap into a code → string table plus the code width in bytes.
 * @param {string} text
 * @returns {{ map: Map<number, string>, codeLength: number }}
 */
function parseToUnicode(text) {
  const map = new Map()
  let codeLength = 0

  for (const block of cmapBlocks(text, 'begincodespacerange', 'endcodespacerange')) {
    for (const match of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const width = match[1].length / 2
      if (width === 1 || width === 2) codeLength = Math.max(codeLength, width)
    }
  }

  for (const block of cmapBlocks(text, 'beginbfchar', 'endbfchar')) {
    for (const match of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) {
      map.set(Number.parseInt(match[1], 16), hexToText(match[2]))
    }
  }

  for (const block of cmapBlocks(text, 'beginbfrange', 'endbfrange')) {
    const range = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]*)>|\[([^\]]*)\])/g
    let match = range.exec(block)
    while (match) {
      const low = Number.parseInt(match[1], 16)
      const high = Number.parseInt(match[2], 16)
      if (high >= low && high - low <= 0xffff) {
        if (match[3] !== undefined) {
          const base = [...hexToText(match[3])].map((char) => char.codePointAt(0))
          for (let code = low; code <= high; code += 1) {
            const points = base.slice()
            points[points.length - 1] += code - low
            map.set(code, String.fromCodePoint(...points))
          }
        } else if (match[4] !== undefined) {
          const values = [...match[4].matchAll(/<([0-9A-Fa-f]*)>/g)].map((entry) => hexToText(entry[1]))
          values.forEach((value, index) => map.set(low + index, value))
        }
      }
      match = range.exec(block)
    }
  }

  if (!codeLength) codeLength = [...map.keys()].some((code) => code > 0xff) ? 2 : 1
  return { map, codeLength }
}

/** Decode single-byte text through the WinAnsi (CP1252) table. */
function winAnsiText(bytes) {
  let text = ''
  for (const byte of bytes) text += CP1252[byte] ?? String.fromCharCode(byte)
  return text
}

/** Decode text through a parsed ToUnicode CMap. */
function cmapText(bytes, cmap) {
  let text = ''
  for (let index = 0; index + cmap.codeLength <= bytes.length; index += cmap.codeLength) {
    const code = cmap.codeLength === 2 ? bytes.readUInt16BE(index) : bytes[index]
    text += cmap.map.get(code) ?? '\uFFFD'
  }
  return text
}

/**
 * Build the decoder for one font: its ToUnicode map when present, WinAnsi for a
 * simple font, U+FFFD for a composite font whose glyphs cannot be mapped.
 * @returns {(bytes: Buffer) => string}
 */
function fontDecoder(font, objects) {
  const toUnicodeRef = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(font.dict)
  if (toUnicodeRef) {
    const cmapObject = objects.get(Number(toUnicodeRef[1]))
    const bytes = decodeStream(cmapObject)
    if (bytes) {
      const cmap = parseToUnicode(latin1(bytes))
      if (cmap.map.size > 0) return (data) => cmapText(data, cmap)
    }
  }
  if (/\/Subtype\s*\/Type0\b/.test(font.dict)) {
    return (data) => '\uFFFD'.repeat(Math.ceil(data.length / 2))
  }
  return winAnsiText
}

/** Font key → decoder for one page. */
function fontDecoders(resources, objects) {
  const decoders = new Map()
  for (const [key, num] of resources.fonts) {
    const font = objects.get(num)
    if (font) decoders.set(key, fontDecoder(font, objects))
  }
  return decoders
}

/** Refs drawn by `/Contents`, following an indirect array object. */
function contentRefs(pageDict, objects) {
  const refs = []
  const many = /\/Contents\s*\[([^\]]*)\]/.exec(pageDict)
  if (many) {
    for (const match of many[1].matchAll(/(\d+)\s+\d+\s+R/g)) refs.push(Number(match[1]))
  } else {
    const single = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageDict)
    if (single) refs.push(Number(single[1]))
  }
  const resolved = []
  for (const ref of refs) {
    const object = objects.get(ref)
    if (object?.data) {
      resolved.push(ref)
      continue
    }
    if (object) {
      for (const match of object.dict.matchAll(/(\d+)\s+\d+\s+R/g)) resolved.push(Number(match[1]))
    }
  }
  return resolved
}

/** Read a PDF literal string starting at `start` (`(`), returning its bytes and next index. */
function readLiteralString(text, start) {
  let depth = 1
  let index = start + 1
  let out = ''
  while (index < text.length && depth > 0) {
    const char = text[index]
    if (char === '\\') {
      const next = text[index + 1]
      index += 2
      if (next === 'n') out += '\n'
      else if (next === 'r') out += '\r'
      else if (next === 't') out += '\t'
      else if (next === 'b') out += '\b'
      else if (next === 'f') out += '\f'
      else if (next === '\r' || next === '\n') {
        if (next === '\r' && text[index] === '\n') index += 1
      } else if (next >= '0' && next <= '7') {
        let octal = next
        while (index < text.length && octal.length < 3 && text[index] >= '0' && text[index] <= '7') {
          octal += text[index]
          index += 1
        }
        out += String.fromCharCode(Number.parseInt(octal, 8))
      } else {
        out += next ?? ''
      }
      continue
    }
    if (char === '(') {
      depth += 1
      out += char
      index += 1
      continue
    }
    if (char === ')') {
      depth -= 1
      index += 1
      if (depth === 0) break
      out += char
      continue
    }
    out += char
    index += 1
  }
  return { bytes: Buffer.from(out, 'latin1'), next: index }
}

/** Read a PDF hex string starting at `start` (`<`), returning its bytes and next index. */
function readHexString(text, start) {
  let index = start + 1
  let hex = ''
  while (index < text.length && text[index] !== '>') {
    hex += text[index]
    index += 1
  }
  const clean = hex.replace(/\s+/g, '')
  const padded = clean.length % 2 === 0 ? clean : `${clean}0`
  const bytes = /^[0-9A-Fa-f]*$/.test(padded) ? Buffer.from(padded, 'hex') : Buffer.alloc(0)
  return { bytes, next: index + 1 }
}

/**
 * Tokenize a content stream: strings, numbers, names, array markers, and operators.
 * Inline image data (`BI … ID … EI`) is skipped, since it is binary and never text.
 * @param {string} content
 */
function* contentTokens(content) {
  const length = content.length
  let index = 0
  while (index < length) {
    const char = content[index]

    if (char === '%') {
      while (index < length && content[index] !== '\n' && content[index] !== '\r') index += 1
      continue
    }
    if (char === '(') {
      const { bytes, next } = readLiteralString(content, index)
      index = next
      yield { type: 'string', bytes }
      continue
    }
    if (char === '<' && content[index + 1] === '<') {
      index += 2
      yield { type: 'dictStart' }
      continue
    }
    if (char === '>' && content[index + 1] === '>') {
      index += 2
      yield { type: 'dictEnd' }
      continue
    }
    if (char === '<') {
      const { bytes, next } = readHexString(content, index)
      index = next
      yield { type: 'string', bytes }
      continue
    }
    if (char === '[') {
      index += 1
      yield { type: 'arrayStart' }
      continue
    }
    if (char === ']') {
      index += 1
      yield { type: 'arrayEnd' }
      continue
    }
    if (char === '/') {
      let next = index + 1
      while (next < length && !/[\s()[\]<>{}%/]/.test(content[next])) next += 1
      const value = content.slice(index + 1, next)
      index = next
      yield { type: 'name', value }
      continue
    }
    if (char === '-' || char === '+' || (char >= '0' && char <= '9') || char === '.') {
      let next = index
      while (next < length && /[-+0-9.eE]/.test(content[next])) next += 1
      const value = Number(content.slice(index, next))
      index = next
      yield Number.isFinite(value) ? { type: 'number', value } : { type: 'null' }
      continue
    }
    if (/[A-Za-z'"*]/.test(char)) {
      let next = index
      let value = ''
      while (next < length && /[A-Za-z'"*]/.test(content[next])) {
        value += content[next]
        next += 1
      }
      index = next
      if (value === 'ID') {
        const end = /\sEI\b/.exec(content.slice(index))
        index = end ? index + end.index + end[0].length : length
        continue
      }
      yield { type: 'operator', value }
      continue
    }
    index += 1
  }
}

/**
 * Execute a content stream's text operators and return the text it draws.
 * @param {string} content
 * @param {{ decoders: Map<string, (bytes: Buffer) => string>, xobjects: Map<string, number> }} page
 * @param {Map<number, { dict: string, data?: Buffer }>} objects
 * @param {number} [depth] form-XObject recursion depth
 * @returns {string}
 */
/** Rough advance width of a character, in ems, biased high to avoid false word gaps. */
function advanceWidth(char) {
  if (char === ' ') return 0.28
  if ('iljtfrI.,;:!|\'"()[]'.includes(char)) return 0.34
  if ('MWmw@'.includes(char)) return 0.88
  if (char >= '0' && char <= '9') return 0.58
  if (char >= 'A' && char <= 'Z') return 0.68
  return 0.54
}

/** Estimated width of a text run, in text-space units. */
function advance(text, fontSize) {
  let width = 0
  for (const char of text) width += advanceWidth(char)
  return width * fontSize
}

function extractText(content, page, objects, depth = 0) {
  let out = ''
  let run = ''
  let decoder = winAnsiText
  let lastName = ''
  let arrayDepth = 0
  let fontSize = 12
  let x = 0
  let y = 0
  let lastRun = null
  let operands = []

  const pushLine = () => {
    let end = out.length
    while (end > 0 && (out[end - 1] === ' ' || out[end - 1] === '\t')) end -= 1
    if (end !== out.length) out = out.slice(0, end)
    if (out && !out.endsWith('\n')) out += '\n'
  }
  // Recover layout from the text position: a vertical move starts a new line, and a
  // horizontal gap wider than the estimated advance is a word gap the stream never
  // encoded as a space.
  const separator = () => {
    if (!lastRun) return
    if (Math.abs(y - lastRun.y) > Math.max(1, fontSize * 0.5)) {
      pushLine()
      return
    }
    const gap = x - (lastRun.x + lastRun.width)
    if (gap > Math.max(1, fontSize * 0.18) && out && !out.endsWith(' ') && !out.endsWith('\n')) {
      out += ' '
    }
  }
  const show = () => {
    if (!run) return
    separator()
    out += run
    lastRun = { x, y, width: advance(run, fontSize) }
    run = ''
  }

  for (const token of contentTokens(content)) {
    if (token.type === 'name') {
      lastName = token.value
      continue
    }
    if (token.type === 'number') {
      if (arrayDepth > 0 && token.value <= SPACE_KERN) run += ' '
      operands.push(token.value)
      continue
    }
    if (token.type === 'arrayStart') {
      arrayDepth += 1
      continue
    }
    if (token.type === 'arrayEnd') {
      arrayDepth = Math.max(0, arrayDepth - 1)
      continue
    }
    if (token.type === 'string') {
      run += decoder(token.bytes)
      continue
    }
    if (token.type !== 'operator') continue

    switch (token.value) {
      case 'Tf': {
        decoder = page.decoders.get(lastName) ?? winAnsiText
        const size = operands[operands.length - 1]
        if (typeof size === 'number' && size > 0) fontSize = size
        break
      }
      case 'Td':
      case 'TD':
        x += operands[0] ?? 0
        y += operands[1] ?? 0
        break
      case 'Tm':
        x = operands[4] ?? x
        y = operands[5] ?? y
        break
      case 'BT':
        x = 0
        y = 0
        break
      case 'T*':
        y -= fontSize * 1.2
        break
      case 'Tj':
      case 'TJ':
        show()
        break
      case "'":
      case '"':
        y -= fontSize * 1.2
        pushLine()
        show()
        break
      case 'Do': {
        if (depth >= MAX_FORM_DEPTH) break
        const ref = page.xobjects.get(lastName)
        if (ref === undefined) break
        const object = objects.get(ref)
        if (!object || !/\/Subtype\s*\/Form\b/.test(object.dict)) break
        const bytes = decodeStream(object)
        if (!bytes) break
        show()
        // A form carries its own resources; they win over the page's for the names
        // the form declares, while undeclared names fall back to the page context.
        const formResources = pageResources(object.dict, null, objects)
        const formContext = {
          decoders: new Map([...page.decoders, ...fontDecoders(formResources, objects)]),
          xobjects: new Map([...page.xobjects, ...formResources.xobjects]),
        }
        out += extractText(latin1(bytes), formContext, objects, depth + 1)
        pushLine()
        break
      }
      default:
        break
    }
    operands = []
  }
  show()
  return out
}

/** Drop control characters and normalise line endings. */
function sanitize(text) {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n')
}

/** True when a page's text is worth returning: present, and not mostly unmapped glyphs. */
function hasText(text) {
  const trimmed = text.trim()
  if (!trimmed) return false
  const replacement = trimmed.match(/\uFFFD/g)?.length ?? 0
  return replacement / trimmed.length <= MAX_REPLACEMENT_SHARE
}

/** Collect pages in reading order, preferring the catalog's page tree. */
function collectPages(objects, order) {
  const pages = []
  const seen = new Set()

  const walk = (num, inherited) => {
    if (seen.has(num)) return
    seen.add(num)
    const object = objects.get(num)
    if (!object) return
    const resources = pageResources(object.dict, inherited, objects)
    if (/\/Type\s*\/Page\b/.test(object.dict) && !/\/Type\s*\/Pages\b/.test(object.dict)) {
      pages.push({ num, dict: object.dict, resources })
      return
    }
    const kids = /\/Kids\s*\[([^\]]*)\]/.exec(object.dict)
    if (!kids) return
    for (const match of kids[1].matchAll(/(\d+)\s+\d+\s+R/g)) walk(Number(match[1]), resources)
  }

  const catalog = [...objects.values()].find((object) => /\/Type\s*\/Catalog\b/.test(object.dict))
  const root = catalog ? /\/Pages\s+(\d+)\s+\d+\s+R/.exec(catalog.dict) : null
  if (root) walk(Number(root[1]), null)

  if (pages.length === 0) {
    for (const num of order) {
      const object = objects.get(num)
      if (!object || !/\/Type\s*\/Page\b/.test(object.dict)) continue
      pages.push({ num, dict: object.dict, resources: pageResources(object.dict, null, objects) })
    }
  }
  return pages
}

/** Text of one page, concatenating its content streams and any form XObjects. */
function pageText(page, objects) {
  const decoders = fontDecoders(page.resources, objects)
  const context = { decoders, xobjects: page.resources.xobjects }
  let text = ''
  for (const ref of contentRefs(page.dict, objects)) {
    const object = objects.get(ref)
    const bytes = decodeStream(object)
    if (!bytes) continue
    text += `${extractText(latin1(bytes), context, objects)}\n`
  }
  return text
}

/**
 * Extract every text-bearing page of a PDF.
 * @param {Buffer} buffer
 * @param {string} displayPath shown in error messages
 */
function extract(buffer, displayPath) {
  if (latin1(buffer.subarray(0, 5)) !== '%PDF-') {
    throw new Error(`Not a PDF file (missing %PDF- header): ${displayPath}`)
  }
  const src = latin1(buffer)
  if (isEncrypted(src)) {
    throw new Error(
      `PDF is encrypted, so its text cannot be read: ${displayPath}. `
      + 'Decrypt it first, or print it to a new PDF with the password supplied.',
    )
  }

  const { objects, order } = parseObjects(src)
  const pages = collectPages(objects, order)
  if (pages.length === 0) {
    throw new Error(`No page objects found; the file may be damaged: ${displayPath}`)
  }

  const extracted = pages
    .map((page, index) => ({ page: index + 1, text: sanitize(pageText(page, objects)).trim() }))
    .filter((page) => hasText(page.text))
  if (extracted.length === 0) {
    throw new Error(
      `No extractable text found (scanned or image-only PDF?): ${displayPath}`,
    )
  }

  let total = 0
  const kept = []
  let truncated = false
  for (const page of extracted) {
    if (total + page.text.length > MAX_TOTAL_CHARS) {
      const room = Math.max(0, MAX_TOTAL_CHARS - total)
      if (room > 0) kept.push({ page: page.page, text: page.text.slice(0, room) })
      truncated = true
      break
    }
    total += page.text.length
    kept.push(page)
  }

  return { pageCount: extracted.length, pages: kept, truncated }
}

/** Read the file through Node's fs, used by tests and by calls without a host context. */
async function readFromDisk(input) {
  const path = resolvePath(input)
  const buffer = await readFile(path)
  if (buffer.length > MAX_FILE_BYTES) {
    throw new Error(`PDF is larger than the ${MAX_FILE_BYTES} byte limit: ${path}`)
  }
  return { buffer, displayPath: path }
}

/**
 * Read the file through the host filesystem service when a context supplies one, so
 * relative paths resolve against the session directory and the file policy applies.
 */
async function readFromHost(host, input) {
  const { fs, workingDirectory, agent, signal } = host
  let cwd
  try {
    if (workingDirectory && agent) cwd = await workingDirectory.ensure(agent, signal)
  } catch {
    cwd = undefined
  }
  const target = await fs.resolve(input, { cwd, signal })
  const bytes = await fs.readBytes(target, signal, MAX_FILE_BYTES)
  return { buffer: Buffer.from(bytes), displayPath: target.displayPath ?? input }
}

/** Run the extraction against whichever reader is available. */
async function run(args, host) {
  if (typeof args?.input !== 'string' || args.input.length === 0) {
    throw new Error('input must be a non-empty path to a PDF file')
  }
  const { buffer, displayPath } = host?.fs ? await readFromHost(host, args.input) : await readFromDisk(args.input)
  const result = extract(buffer, displayPath)
  if (!Array.isArray(args.pages)) return result
  const wanted = new Set(args.pages)
  return { ...result, pages: result.pages.filter((page) => wanted.has(page.page)) }
}

/** Raw registry definition; the host-context wiring is added in `apply`. */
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
        description: 'Path to the PDF file to read, resolved by the filesystem backend.',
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
  execute: (args) => run(args, null),
}

/**
 * Register the tool for the lifetime of this plugin row.
 * @param ctx - host context; the registration is removed when the row unloads.
 */
export function apply(ctx) {
  const tool = {
    ...definition,
    // `fs` and `workingDirectory` are read per call rather than injected, so the tool
    // still registers in a profile that mounts neither and resolves paths itself.
    execute: (args, exec) => run(args, {
      fs: ctx.get('fs'),
      workingDirectory: ctx.get('workingDirectory'),
      agent: exec?.agent,
      signal: exec?.signal,
    }),
  }
  ctx.effect(() => ctx.tools.register(tool), 'pdf-reader tool')
}
