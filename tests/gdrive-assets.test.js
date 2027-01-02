// Unit tests for Google Drive external assets folder sync (src/js/cloud-gdrive-assets.js).
// Runs directly with Node (no browser/Playwright required):
//   node tests/gdrive-assets.test.js
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const srcPath = path.resolve(__dirname, '../src/js/cloud-gdrive-assets.js')
const code = fs.readFileSync(srcPath, 'utf8')

function createContext(overrides = {}) {
  const ctx = {
    console,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Math,
    Blob,
    Uint8Array,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    decodeURIComponent,
    isObj: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
    str: (v) => (v == null ? '' : String(v)),
    docAssetKeys: (d) => Object.keys((d && d.assets) || {}),
    fileSafe: (s) => String(s).replace(/[^\w.-]+/g, '_'),
    tt: (s) => s,
    gdFile: (id) => 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id),
    GD_API: 'https://www.googleapis.com/drive/v3',
    GD_UP: 'https://www.googleapis.com/upload/drive/v3',
    GD_SIMPLE_MAX: 5 * 1024 * 1024,
    CLOUD_UPLOAD_TIMEOUT: 120000,
    gdCheck: (r) => r,
    cloudFetch: async () => { throw new Error('unexpected cloudFetch') },
    S: { doc: { assets: {} } },
    renderPage: () => {},
    ...overrides,
  }
  vm.createContext(ctx)
  vm.runInContext(code, ctx, { filename: 'cloud-gdrive-assets.js' })
  return ctx
}

let passed = 0
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++
      console.log(`ok   ${name}`)
    })
    .catch((err) => {
      console.error(`FAIL ${name}`)
      console.error(err)
      process.exitCode = 1
    })
}

async function main() {
  const ctx = createContext()

  await test('asset ref helpers and mime extensions', () => {
    assert.equal(ctx.gdIsAssetRef('gdrive-asset:abc123'), true)
    assert.equal(ctx.gdIsAssetRef('data:image/png;base64,AAA'), false)
    assert.equal(ctx.gdAssetFileIdOf('gdrive-asset:abc123'), 'abc123')
    assert.equal(ctx.gdExtForMime('image/png'), 'png')
    assert.equal(ctx.gdExtForMime('application/pdf'), 'pdf')
    assert.equal(ctx.gdExtForMime('application/x-unknown'), 'bin')
  })

  await test('gdDataUrlToBlob decodes base64 data URLs with original MIME type', async () => {
    const dataUrl = 'data:text/plain;base64,' + Buffer.from('hola offidia').toString('base64')
    const { mime, blob } = ctx.gdDataUrlToBlob(dataUrl)
    assert.equal(mime, 'text/plain')
    assert.equal(await blob.text(), 'hola offidia')
  })

  await test('gdExternalizeDocAssets creates assets folder in same parent, uploads once, and deduplicates on next save', async () => {
    const store = new Map()
    const baseId = 'base-1'
    const parentId = 'folder-offidia'
    store.set(baseId, {
      id: baseId,
      name: 'Recursos.html',
      mimeType: 'text/html',
      parents: [parentId],
      appProperties: {},
    })
    let seq = 1
    let uploads = 0
    const calls = []
    const gdCall = async (url, opt = {}) => {
      calls.push({ url, method: opt.method || 'GET', body: opt.body })
      if (url === 'https://www.googleapis.com/drive/v3/files?fields=id,name,parents' && opt.method === 'POST') {
        const meta = JSON.parse(opt.body)
        const id = 'assets-folder-' + seq++
        store.set(id, { id, ...meta, trashed: false })
        return { json: () => ({ id, name: meta.name, parents: meta.parents }) }
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && (opt.method || 'GET') === 'GET') {
        const id = decodeURIComponent(url.split('/files/')[1].split('?')[0])
        const f = store.get(id)
        if (!f) throw Object.assign(new Error('not found'), { name: 'NotFoundError' })
        return { json: () => ({ ...f }) }
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && opt.method === 'PATCH') {
        const id = decodeURIComponent(url.split('/files/')[1].split('?')[0])
        const f = store.get(id)
        const patch = JSON.parse(opt.body)
        if (patch.appProperties) f.appProperties = { ...f.appProperties, ...patch.appProperties }
        return { json: () => ({ ...f }) }
      }
      if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files?') && opt.method === 'POST') {
        uploads++
        const id = 'asset-file-' + seq++
        store.set(id, { id, mimeType: 'application/octet-stream', size: 100 })
        return { json: () => ({ id, name: 'asset-' + id, size: 100 }) }
      }
      throw new Error('unexpected call: ' + url)
    }

    const c = createContext({ gdCall })
    const imgData = 'data:image/png;base64,' + Buffer.from('fake-png-bytes').toString('base64')
    const pdfData = 'data:application/pdf;base64,' + Buffer.from('fake-pdf-bytes').toString('base64')
    const doc = {
      docId: 'd1',
      title: 'Recursos',
      pages: [],
      assets: { img1: imgData, pdf1: pdfData },
    }
    const baseRaw = store.get(baseId)
    const ref = { id: baseId, name: 'Recursos.html' }

    // First save -> creates assets/ folder in parent folder & uploads 2 assets
    const r1 = await c.gdExternalizeDocAssets(ref, baseRaw, doc, null)
    assert.equal(r1.changed, true)
    assert.equal(uploads, 2)
    assert.match(r1.doc.assets.img1, /^gdrive-asset:asset-file-/)
    assert.match(r1.doc.assets.pdf1, /^gdrive-asset:asset-file-/)
    // Original doc in memory stays as real data URLs
    assert.equal(doc.assets.img1, imgData)
    assert.equal(doc.assets.pdf1, pdfData)
    // Base file links the assets folder in appProperties and folder lives inside parentId
    const folderId = baseRaw.appProperties.offidiaAssetsFolderId
    assert.ok(folderId)
    assert.deepEqual(store.get(folderId).parents, [parentId])
    assert.equal(store.get(folderId).name, 'assets')

    // Second save with same assets -> ZERO new uploads
    const r2 = await c.gdExternalizeDocAssets(ref, baseRaw, doc, null)
    assert.equal(r2.changed, true)
    assert.equal(uploads, 2, 'unchanged assets must not be re-uploaded')
    assert.equal(r2.doc.assets.img1, r1.doc.assets.img1)
    assert.equal(r2.doc.assets.pdf1, r1.doc.assets.pdf1)

    // Saving an already-externalized doc -> changed=false, ZERO uploads
    const r3 = await c.gdExternalizeDocAssets(ref, baseRaw, r2.doc, null)
    assert.equal(r3.changed, false)
    assert.equal(uploads, 2)
  })

  await test('gdAssetResolve returns cached asset immediately and triggers lazy download when absent', async () => {
    let fetched = 0
    let rendered = 0
    const S = { doc: { assets: { img1: 'gdrive-asset:fid-99' } } }
    const c = createContext({
      S,
      renderPage: () => { rendered++ },
      gdCall: async () => {
        fetched++
        return { headers: { get: () => 'text/plain' }, body: 'data:text/plain;base64,aG9sYQ==' }
      },
    })
    assert.equal(c.gdAssetResolve('img1', 'gdrive-asset:fid-99'), '')
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(fetched, 1)
    assert.equal(S.doc.assets.img1, 'data:text/plain;base64,aG9sYQ==')
    assert.equal(c.gdAssetResolve('img1', 'gdrive-asset:fid-99'), 'data:text/plain;base64,aG9sYQ==')
    assert.ok(rendered >= 1)
  })

  await test('gdEvaluateUnusedAssets tracks unused files and expires them only after 30 days', () => {
    const DAY = 24 * 60 * 60 * 1000
    const now = 100 * DAY
    const folderFiles = [
      { id: 'active', name: 'a.png', size: '100', trashed: false },
      { id: 'recent', name: 'r.png', size: '200', trashed: false },
      { id: 'old', name: 'o.pdf', size: '3000', trashed: false },
      { id: 'new-unused', name: 'n.png', size: '400', trashed: false },
    ]
    const usedIds = new Set(['active'])
    const prevMap = {
      active: 10 * DAY,
      recent: now - 5 * DAY,
      old: now - 31 * DAY,
      gone: 5 * DAY,
    }
    const res = ctx.gdEvaluateUnusedAssets(folderFiles, usedIds, prevMap, now)
    assert.equal('active' in res.nextMap, false, 'used file should be cleared from unused map')
    assert.equal('gone' in res.nextMap, false, 'deleted file should be pruned from map')
    assert.equal(res.nextMap['new-unused'], now, 'newly unused file starts counting from now')
    assert.equal(res.unused.length, 3)
    assert.equal(res.expired.length, 1)
    assert.equal(res.expired[0].id, 'old')
  })

  console.log(`\n${passed} tests passed`)
}

main()
