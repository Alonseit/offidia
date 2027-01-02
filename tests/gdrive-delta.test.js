// Unit tests for Google Drive sidecar delta incremental sync (src/js/cloud-gdrive-delta.js).
// Runs directly with Node (no browser/Playwright required):
//   node tests/gdrive-delta.test.js
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const srcPath = path.resolve(__dirname, '../src/js/cloud-gdrive-delta.js')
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
    TextEncoder,
    encodeURIComponent,
    isObj: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
    str: (v) => (v == null ? '' : String(v)),
    utf8Len: (s) => (typeof s === 'string' ? new TextEncoder().encode(s).length : s.size),
    syncStripped: (d) => d,
    docAssetKeys: (d) => Object.keys((d && d.assets) || {}),
    tt: (s) => s,
    cloudError: (name, msg) => Object.assign(new Error(msg), { name }),
    gdMeta: (m) => ({
      id: String(m.id || ''),
      name: String(m.name || ''),
      rev: String(m.headRevisionId || (m.version != null ? 'v' + m.version : '')),
      size: +m.size || 0,
      modified: Date.parse(m.modifiedTime) || 0,
    }),
    gdFile: (id) => 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id),
    GD_UP: 'https://www.googleapis.com/upload/drive/v3',
    GD_SIMPLE_MAX: 5 * 1024 * 1024,
    CLOUD_TIMEOUT: 20000,
    CLOUD_UPLOAD_TIMEOUT: 120000,
    PLG: { list: [] },
    encIs: () => false,
    ...overrides,
  }
  vm.createContext(ctx)
  vm.runInContext(code, ctx, { filename: 'cloud-gdrive-delta.js' })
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

  await test('composite rev round-trips cleanly', () => {
    assert.equal(ctx.gdCompositeRev('h1', ''), 'h1')
    assert.equal(ctx.gdCompositeRev('h1', 'd2'), 'h1:d2')
    assert.deepEqual({ ...ctx.gdSplitRev('h1') }, { baseRev: 'h1', deltaRev: '' })
    assert.deepEqual({ ...ctx.gdSplitRev('h1:d2') }, { baseRev: 'h1', deltaRev: 'd2' })
  })

  await test('compute and apply delta for page edit, addition, deletion, reorder, and metadata', () => {
    const base = {
      docId: 'doc-1',
      title: 'Original',
      home: 'p1',
      extraOld: 'remove-me',
      pages: [
        { id: 'p1', title: 'One', blocks: [{ id: 'b1', type: 'p', html: 'hello' }] },
        { id: 'p2', title: 'Two', blocks: [{ id: 'b2', type: 'p', html: 'world' }] },
      ],
      assets: { a1: 'data:image/png;base64,AAA', a2: 'data:image/png;base64,BBB' },
    }
    const next = {
      docId: 'doc-1',
      title: 'Updated',
      home: 'p1',
      pages: [
        { id: 'p3', title: 'Three', blocks: [{ id: 'b3', type: 'p', html: 'new' }] },
        { id: 'p1', title: 'One', blocks: [{ id: 'b1', type: 'p', html: 'hello edited' }] },
      ],
      assets: { a1: 'data:image/png;base64,AAA', a3: 'data:image/png;base64,CCC' },
    }
    const delta = ctx.gdComputeDelta(base, next, 'h1', 1, 1)
    assert.equal(delta.baseRev, 'h1')
    assert.equal(delta.meta.title, 'Updated')
    assert.deepEqual([...delta.delMeta], ['extraOld'])
    assert.deepEqual([...delta.delPages], ['p2'])
    assert.deepEqual([...delta.pageOrder], ['p3', 'p1'])
    assert.equal(delta.assets.a1, undefined, 'unchanged asset must not be included in delta')
    assert.equal(delta.assets.a3, 'data:image/png;base64,CCC')
    assert.deepEqual([...delta.delAssets], ['a2'])

    const merged = ctx.gdApplyDelta(base, delta)
    assert.equal(merged.title, 'Updated')
    assert.equal('extraOld' in merged, false)
    assert.deepEqual([...merged.pages.map((p) => p.id)], ['p3', 'p1'])
    assert.equal(merged.pages[1].blocks[0].html, 'hello edited')
    assert.equal(merged.assets.a1, 'data:image/png;base64,AAA')
    assert.equal(merged.assets.a3, 'data:image/png;base64,CCC')
    assert.equal('a2' in merged.assets, false)
    // base must remain untouched
    assert.equal(base.title, 'Original')
    assert.equal(base.pages.length, 2)
  })

  await test('shouldUseDelta enforces maxOps and maxBytes compaction thresholds', () => {
    assert.equal(ctx.gdShouldUseDelta('{"a":1}', 10 * 1024 * 1024, 1), true)
    assert.equal(ctx.gdShouldUseDelta('{"a":1}', 10 * 1024 * 1024, 51), false)
    assert.equal(ctx.gdShouldUseDelta('x'.repeat(5 * 1024 * 1024), 100 * 1024 * 1024, 1), false)
    assert.equal(ctx.gdShouldUseDelta('x'.repeat(100 * 1024), 200 * 1024, 1), false)
    assert.equal(ctx.gdShouldUseDelta('x'.repeat(30 * 1024), 200 * 1024, 1), true)
  })

  await test('gdDeltaWrite creates sidecar on first edit, patches sidecar on second edit, and compacts on maxOps', async () => {
    const store = new Map()
    let seq = 1
    const baseId = 'base-1'
    const baseHtml = '<html>base</html>'
    store.set(baseId, {
      id: baseId,
      name: 'Recursos.html',
      mimeType: 'text/html',
      content: baseHtml,
      headRevisionId: 'b1',
      version: 1,
      size: baseHtml.length,
      modifiedTime: new Date().toISOString(),
      trashed: false,
      appProperties: {},
    })
    const calls = []
    const gdCall = async (url, opt = {}) => {
      calls.push({ url, method: opt.method || 'GET', body: opt.body })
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
        const txt = await opt.body.text()
        const id = 'delta-' + seq++
        const f = {
          id,
          name: 'Recursos.offidia-delta.json',
          mimeType: 'application/json',
          content: txt,
          headRevisionId: 'd1',
          version: 1,
          size: txt.length,
          modifiedTime: new Date().toISOString(),
          trashed: false,
          appProperties: { offidiaDeltaFor: baseId },
        }
        store.set(id, f)
        return { json: () => ({ ...f }) }
      }
      if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files/') && opt.method === 'PATCH') {
        const id = decodeURIComponent(url.split('/files/')[1].split('?')[0])
        const f = store.get(id)
        f.content = opt.body
        f.size = String(opt.body).length
        f.headRevisionId = (id === baseId ? 'b' : 'd') + (++seq)
        f.version++
        return { json: () => ({ ...f }) }
      }
      throw new Error('unexpected call: ' + url)
    }

    const c = createContext({
      gdCall,
      readDocRaw: async () => ({ body: '{}', assets: {}, shell: '<html></html>', plugins: [] }),
      parseDocText: () => null,
      gdResumable: async () => { throw new Error('not expected') },
    })

    const baseDoc = {
      docId: 'd1',
      title: 'Start',
      home: 'p1',
      pages: [{ id: 'p1', title: 'Home', blocks: [{ id: 'b1', type: 'p', html: 'init' }] }],
      assets: {},
    }
    const ref = { id: baseId, name: 'Recursos.html' }

    // Seed cache (as create/read does)
    const cacheMap = vm.runInContext('GD_DELTA_CACHE', c)
    cacheMap.set(baseId, {
      baseRev: 'b1',
      deltaId: '',
      deltaRev: '',
      baseSize: 100000,
      baseDoc: c.gdSnapshotDoc(baseDoc),
      shell: '<html></html>',
      plugins: [],
      seq: 0,
      ops: 0,
    })

    // First edit -> creates sidecar, does NOT upload base HTML
    const doc1 = { ...baseDoc, pages: [{ id: 'p1', title: 'Home', blocks: [{ id: 'b1', type: 'p', html: 'edit 1' }] }] }
    const m1 = await c.gdDeltaWrite(ref, '<html>FULL-1</html>', 'b1', null, { enc: null, doc: doc1, shell: '<html></html>' })
    assert.equal(m1.rev, 'b1:d1')
    assert.equal(store.get(baseId).content, baseHtml, 'base HTML should not be re-uploaded on first delta edit')
    assert.ok(store.get(baseId).appProperties.offidiaDeltaId, 'base file should link sidecar via appProperties')

    // Second edit -> PATCHes existing sidecar only
    const doc2 = { ...baseDoc, pages: [{ id: 'p1', title: 'Home', blocks: [{ id: 'b1', type: 'p', html: 'edit 2' }] }] }
    const m2 = await c.gdDeltaWrite(ref, '<html>FULL-2</html>', m1.rev, null, { enc: null, doc: doc2, shell: '<html></html>' })
    assert.match(m2.rev, /^b1:d\d+$/)
    assert.equal(store.get(baseId).content, baseHtml, 'base HTML should stay untouched on second delta edit')
    const parsedDelta = JSON.parse(store.get(store.get(baseId).appProperties.offidiaDeltaId).content)
    assert.equal(parsedDelta.ops, 2)
    assert.equal(parsedDelta.pages[0].blocks[0].html, 'edit 2')

    // Conflict check -> throws ConflictError on stale deltaRev
    await assert.rejects(
      () => c.gdDeltaWrite(ref, '<html>STALE</html>', m1.rev, null, { enc: null, doc: doc2, shell: '<html></html>' }),
      (e) => e && e.name === 'ConflictError'
    )

    // Force compaction by hitting maxOps
    cacheMap.get(baseId).ops = 50
    const doc3 = { ...baseDoc, pages: [{ id: 'p1', title: 'Home', blocks: [{ id: 'b1', type: 'p', html: 'compacted' }] }] }
    const m3 = await c.gdDeltaWrite(ref, '<html>FULL-COMPACTED</html>', m2.rev, null, { enc: null, doc: doc3, shell: '<html></html>' })
    assert.equal(store.get(baseId).content, '<html>FULL-COMPACTED</html>', 'compaction must update base HTML')
    const resetDelta = JSON.parse(store.get(store.get(baseId).appProperties.offidiaDeltaId).content)
    assert.equal(resetDelta.empty, true, 'sidecar must be reset to empty after compaction')
    assert.equal(resetDelta.baseRev, m3.baseRev)
  })

  console.log(`\n${passed} tests passed`)
}

main()
