# PDF Reader

Adds the `pdf-reader` tool: extract the text of a PDF file page by page on the
machine that hosts the agent, without rendering pages or calling external software.

## What it does

- Reads streams and content streams directly: FlateDecode, ASCIIHexDecode, object
  streams (`/ObjStm`), and form XObjects.
- Decrypts files protected by the standard security handler when the **empty user
  password** unlocks them — the usual owner-password-only files, from RC4 (revisions
  2–3) through AES-128 (revision 4) to AES-256 (revisions 5–6).
- Decodes text through each font's `/ToUnicode` CMap, so PDFs written by Chrome,
  Word, and similar tools (Identity-H CID fonts) read correctly, not as ciphertext.
- Reads simple fonts through WinAnsi/CP1252 when no CMap is present, and fixes the
  common InDesign case where a Type1 subset declares a two-byte codespace but uses
  one-byte codes.
- Rebuilds line and word breaks from text-positioning operators and `TJ` adjustments,
  so output reads as text rather than one token per operator.
- Caps a result at 150,000 characters and reports `truncated`; caps a file at 48 MiB.
- Returns pages that contain text, numbered by their position in the document.

## Limits

- Not OCR. Text that exists only inside images is not extracted; such a file is
  reported as having no extractable text rather than returning bytes.
- A font with no `/ToUnicode` map and no simple one-byte encoding cannot be decoded:
  its glyphs come back as `U+FFFD` in place of the text.
- A PDF that needs a user password is refused with a distinct error; an unsupported
  security handler (for example a public-key handler) is reported as unsupported.
- Page order follows the catalog's page tree, falling back to object order for files
  with no usable catalog.

## Test

```powershell
cd dsh-pdf-reader
npm test        # node --test tests/
```

Every fixture is generated in memory by `tests/fixtures.mjs`, so the suite needs no
binary files and no network.
