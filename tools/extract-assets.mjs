#!/usr/bin/env node
// Extracts embedded Offidia assets (both inline doc.assets and <script type="application/offidia+asset"> blocks)
// from a huge monolithic HTML file using streaming chunk scans, writes binary files into assets/,
// and outputs a lightweight HTML with doc.assetMeta for lazy loading.
//
// Usage:
//   node tools/extract-assets.mjs <input.html> --out <output.html> [--assets-dir <dir>] [--store local|gdrive|dav] [--dry-run] [--shell <offidia.html>]

import fs from 'node:fs'
import path from 'node:path'

const DOC_ATTR = Buffer.from(' id="offidia-doc"')
const GT = Buffer.from('>')
const SCRIPT_CLOSE = Buffer.from('</script>')
const ASSET_TAG = Buffer.from('<script type="application/offidia+asset"')
const PLUGIN_TAG = Buffer.from('<script type="application/offidia+plugin"')
const CHUNK_SIZE = 16 * 1024 * 1024

const EXT_MAP = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/bmp': 'bmp',
  'application/pdf': 'pdf', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
  'audio/mp4': 'm4a', 'text/plain': 'txt', 'application/zip': 'zip', 'application/json': 'json',
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function parseArgs(argv) {
  const out = { input: '', output: '', assetsDir: '', store: 'local', dryRun: false, shell: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') out.output = path.resolve(argv[++i])
    else if (a === '--assets-dir') out.assetsDir = path.resolve(argv[++i])
    else if (a === '--store') out.store = argv[++i]
    else if (a === '--shell') out.shell = path.resolve(argv[++i])
    else if (a === '--dry-run') out.dryRun = true
    else if (!a.startsWith('--') && !out.input) out.input = path.resolve(a)
    else { console.error(`Unknown arg: ${a}`); process.exit(2) }
  }
  if (!out.input) {
    console.error('Usage: node tools/extract-assets.mjs <input.html> --out <output.html> [--assets-dir <dir>] [--store local|gdrive|dav] [--dry-run] [--shell <offidia.html>]')
    process.exit(2)
  }
  if (!out.output) {
    const parsed = path.parse(out.input)
    out.output = path.join(parsed.dir, `${parsed.name}-lite${parsed.ext || '.html'}`)
  }
  if (!out.assetsDir) out.assetsDir = path.join(path.dirname(out.output), 'assets')
  return out
}

function attrText(s) {
  return s.replace(/&(quot|lt|gt|amp);/g, (_, e) => ({ quot: '"', lt: '<', gt: '>', amp: '&' })[e])
}

function assetKeyOf(tag) {
  const m = / data-key="([^"]*)"/.exec(tag)
  return m ? attrText(m[1]) : ''
}

function decodeDataUrl(raw) {
  const s = raw.trim()
  const comma = s.indexOf(',')
  if (comma < 0) return null
  const head = s.slice(0, comma)
  const mime = (head.match(/^data:([^;,]+)/i) || [])[1]?.toLowerCase() || 'application/octet-stream'
  const body = s.slice(comma + 1)
  const buf = /;base64/i.test(head) ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body.replace(/%3C/gi, '<')), 'utf8')
  return { mime, buf }
}

function mimeGroup(mime) {
  if (mime.startsWith('image/')) return 'images'
  if (mime === 'application/pdf') return 'pdf'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return 'other'
}

class FileScanner {
  constructor(filePath) {
    this.fd = fs.openSync(filePath, 'r')
    this.size = fs.fstatSync(this.fd).size
    this.cs = 0
    this.cu = Buffer.alloc(0)
  }
  close() { fs.closeSync(this.fd) }
  load(pos) {
    const len = Math.min(CHUNK_SIZE, this.size - pos)
    if (len <= 0) { this.cs = pos; this.cu = Buffer.alloc(0); return }
    const buf = Buffer.allocUnsafe(len)
    const read = fs.readSync(this.fd, buf, 0, len, pos)
    this.cs = pos
    this.cu = read === len ? buf : buf.subarray(0, read)
  }
  has(pos, n) { return pos >= this.cs && pos + n <= this.cs + this.cu.length }
  readRange(a, b) {
    if (b <= a) return Buffer.alloc(0)
    if (this.has(a, b - a)) return this.cu.subarray(a - this.cs, b - this.cs)
    const buf = Buffer.allocUnsafe(b - a)
    fs.readSync(this.fd, buf, 0, b - a, a)
    return buf
  }
  find(pattern, pos) {
    if (pos >= this.size) return -1
    if (!this.has(pos, pattern.length)) this.load(pos)
    for (;;) {
      let i = pos - this.cs
      let next = this.cs + this.cu.length
      for (;;) {
        i = this.cu.indexOf(pattern[0], i)
        if (i < 0) break
        if (i + pattern.length > this.cu.length) { next = this.cs + i; break }
        if (this.cu.subarray(i, i + pattern.length).equals(pattern)) return this.cs + i
        i++
      }
      if (this.cs + this.cu.length >= this.size) return -1
      pos = next
      this.load(pos)
    }
  }
  startsAt(pattern, pos) {
    if (pos + pattern.length > this.size) return false
    if (!this.has(pos, pattern.length)) this.load(pos)
    return this.cu.subarray(pos - this.cs, pos - this.cs + pattern.length).equals(pattern)
  }
  skipSpace(pos) {
    for (; pos < this.size; pos++) {
      if (!this.has(pos, 1)) this.load(pos)
      if (this.cu[pos - this.cs] > 32) break
    }
    return pos
  }
}

function main() {
  const opt = parseArgs(process.argv.slice(2))
  if (!fs.existsSync(opt.input)) {
    console.error(`Input not found: ${opt.input}`)
    process.exit(1)
  }
  if (!opt.dryRun) fs.mkdirSync(opt.assetsDir, { recursive: true })

  const scanner = new FileScanner(opt.input)
  const assetMeta = {}
  const stats = { count: 0, totalRaw: 0, totalBin: 0, groups: {} }
  const record = (key, rawText) => {
    const dec = decodeDataUrl(rawText)
    if (!dec) return
    const ext = EXT_MAP[dec.mime] || 'bin'
    const fname = `${key}.${ext}`
    if (!opt.dryRun) fs.writeFileSync(path.join(opt.assetsDir, fname), dec.buf)
    assetMeta[key] = { mime: dec.mime, size: dec.buf.length, ext, store: opt.store, path: fname }
    stats.count++
    stats.totalRaw += rawText.length
    stats.totalBin += dec.buf.length
    const g = mimeGroup(dec.mime)
    if (!stats.groups[g]) stats.groups[g] = { count: 0, bytes: 0 }
    stats.groups[g].count++
    stats.groups[g].bytes += dec.buf.length
  }

  let docJson, plugins = [], preHtml = '', postHtml = ''
  try {
    const a = scanner.find(DOC_ATTR, 0)
    const g = a < 0 ? -1 : scanner.find(GT, a + DOC_ATTR.length)
    const end = g < 0 ? -1 : scanner.find(SCRIPT_CLOSE, g + 1)
    if (end < 0) throw new Error('Could not locate #offidia-doc block in input HTML')
    const start = g + 1
    const bodyText = scanner.readRange(start, end).toString('utf8').replace(/\r\n/g, '\n').trim()
    docJson = JSON.parse(bodyText)

    // Extract inline doc.assets if present
    if (docJson.assets && typeof docJson.assets === 'object') {
      for (const [k, v] of Object.entries(docJson.assets)) {
        if (typeof v === 'string' && v.startsWith('data:')) record(k, v)
      }
      delete docJson.assets
    }

    // Stream through <script type="application/offidia+asset"> and plugin blocks
    let i = end + SCRIPT_CLOSE.length
    for (;;) {
      const j = scanner.skipSpace(i)
      const isAsset = scanner.startsAt(ASSET_TAG, j)
      const isPlugin = !isAsset && scanner.startsAt(PLUGIN_TAG, j)
      if (!isAsset && !isPlugin) break
      const gt = scanner.find(GT, j)
      const e = gt < 0 ? -1 : scanner.find(SCRIPT_CLOSE, gt + 1)
      if (e < 0) break
      const tag = scanner.readRange(j, gt + 1).toString('utf8')
      const val = scanner.readRange(gt + 1, e).toString('utf8')
      if (isAsset) {
        const key = assetKeyOf(tag)
        if (key && val) record(key, val)
      } else {
        plugins.push(`\n${tag}${val}${SCRIPT_CLOSE.toString('utf8')}`)
      }
      i = e + SCRIPT_CLOSE.length
    }

    preHtml = scanner.readRange(0, start).toString('utf8')
    postHtml = scanner.readRange(i, scanner.size).toString('utf8')
  } finally {
    scanner.close()
  }

  // Merge assetMeta into document
  docJson.assetMeta = { ...(docJson.assetMeta || {}), ...assetMeta }
  const outDoc = JSON.stringify(docJson, null, 2).replace(/</g, '\\u003c')

  let outHtml
  if (opt.shell && fs.existsSync(opt.shell)) {
    const sh = fs.readFileSync(opt.shell, 'utf8')
    const at = sh.indexOf(DOC_ATTR.toString('utf8'))
    const gt = at < 0 ? -1 : sh.indexOf('>', at + DOC_ATTR.length)
    const cl = gt < 0 ? -1 : sh.indexOf('</script>', gt + 1)
    if (cl < 0) throw new Error('Shell HTML does not contain #offidia-doc')
    outHtml = sh.slice(0, gt + 1) + '\n' + outDoc + '\n' + sh.slice(cl, cl + 9) + plugins.join('') + sh.slice(cl + 9)
  } else {
    outHtml = preHtml + '\n' + outDoc + '\n' + SCRIPT_CLOSE.toString('utf8') + plugins.join('') + postHtml
  }

  if (!opt.dryRun) fs.writeFileSync(opt.output, outHtml, 'utf8')

  const inputSize = fs.statSync(opt.input).size
  const outSize = Buffer.byteLength(outHtml, 'utf8')
  console.log(`${opt.dryRun ? '[DRY RUN] ' : ''}Input:  ${fmtBytes(inputSize)} (${opt.input})`)
  console.log(`${opt.dryRun ? '[DRY RUN] ' : ''}Output: ${fmtBytes(outSize)} (${opt.output})`)
  console.log(`Extracted ${stats.count} assets: ${fmtBytes(stats.totalRaw)} base64 -> ${fmtBytes(stats.totalBin)} binary`)
  for (const [grp, s] of Object.entries(stats.groups)) {
    console.log(`  - ${grp}: ${s.count} files (${fmtBytes(s.bytes)})`)
  }
}

main()
