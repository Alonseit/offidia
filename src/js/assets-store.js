// ---- 외부 자산 저장소: 메타데이터 · 2단계 캐시(RAM + IndexedDB) · 지연 로딩 ----
// 큰 문서(수백 MB)의 이미지 · PDF · 동영상 · 파일을 HTML 본문에서 분리해
// doc.assetMeta에만 메타데이터를 남기고, 실제 바이너리는 외부 저장소(로컬 폴더 · Google Drive · WebDAV)에서
// 필요한 시점(화면 진입 · 버튼 클릭)에 받아 IndexedDB에 캐시한다.
// · 기존 인라인 자산(S.doc.assets)과 100% 호환된다.
// · 저장소 어댑터는 ASSET_BACKENDS[store] = { read, write } 로 확장 가능하다(향후 OneDrive · Dropbox 등).

const ASSET_EXT_MAP = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/bmp': 'bmp',
  'application/pdf': 'pdf', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'webm',
  'audio/mp4': 'm4a', 'text/plain': 'txt', 'text/markdown': 'md', 'application/zip': 'zip',
  'application/json': 'json',
}
const ASSET_MODE_KEY = 'offidia:ext-assets-mode'
const ASSET_LOCAL = { dir: null, name: '' }
const ASSET_IDB_NAME = 'offidia-assets'
const ASSET_IDB_STORE = 'blobs'
const ASSET_MEM_LIMIT = 200
const ASSET_MEM = new Map() // ck -> { url, size, at }
const ASSET_INFLIGHT = new Map() // key -> Promise<Blob | null>
const ASSET_BACKENDS = {} // store -> { read(meta, key, signal), write(key, blob, meta) }
let assetDbP = null
let assetImgObserver = null

function assetExtFromMime(mime, name) {
  const m = str(mime).split(';')[0].trim().toLowerCase()
  if (ASSET_EXT_MAP[m]) return ASSET_EXT_MAP[m]
  const nm = str(name)
  const dot = nm.lastIndexOf('.')
  if (dot > 0 && dot < nm.length - 1) {
    const ext = nm.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '')
    if (ext && ext.length <= 8) return ext
  }
  return 'bin'
}

function assetFileName(key, meta) {
  const ext = (meta && meta.ext) || assetExtFromMime(meta && meta.mime, meta && meta.name)
  return `${key}.${ext}`
}

function normalizeAssetMeta(doc) {
  if (!isObj(doc.assetMeta)) { delete doc.assetMeta; return }
  const out = {}
  for (const [k, v] of Object.entries(doc.assetMeta)) {
    if (!k || !isObj(v)) continue
    const mime = str(v.mime) || 'application/octet-stream'
    const size = Math.max(0, Math.floor(+v.size || 0))
    const store = str(v.store) || 'local'
    const rec = { mime, size, store }
    if (v.name) rec.name = str(v.name)
    if (v.ext) rec.ext = str(v.ext).replace(/[^a-z0-9]/gi, '').toLowerCase()
    if (v.ref) rec.ref = str(v.ref)
    if (v.hash) rec.hash = str(v.hash)
    if (v.path) rec.path = str(v.path)
    out[k] = rec
  }
  if (Object.keys(out).length) doc.assetMeta = out
  else delete doc.assetMeta
}

const assetMetaOf = (key) => (S.doc && S.doc.assetMeta && S.doc.assetMeta[key]) || null
const isExternalAsset = (key) => {
  if (!key) return false
  if (S.doc && S.doc.assets && S.doc.assets[key]) return false
  if (EXTRA_ASSETS && EXTRA_ASSETS[key]) return false
  return !!assetMetaOf(key)
}
const hasAsset = (key) => {
  if (!key) return false
  if (S.doc && S.doc.assets && S.doc.assets[key]) return true
  if (EXTRA_ASSETS && EXTRA_ASSETS[key]) return true
  return !!assetMetaOf(key)
}

function assetExternalModeOn() {
  if (ASSET_LOCAL.dir) return true
  if (S.doc && S.doc.assetMeta && Object.keys(S.doc.assetMeta).length > 0) return true
  if (typeof F !== 'undefined' && F.handle && (F.handle.cloud === 'gdrive' || F.handle.cloud === 'onedrive') && lsGet(ASSET_MODE_KEY, false) === true) return true
  return false
}

function assetActiveStoreName() {
  if (ASSET_LOCAL.dir) return 'local'
  if (typeof F !== 'undefined' && F.handle && F.handle.cloud === 'onedrive') return 'onedrive'
  if (typeof F !== 'undefined' && F.handle && F.handle.cloud === 'gdrive') return 'gdrive'
  if (typeof F !== 'undefined' && F.handle && F.handle.dav) return 'dav'
  return ''
}

function dataUrlToBlob(data) {
  const comma = data.indexOf(',')
  if (comma < 0) return new Blob([], { type: 'application/octet-stream' })
  const head = data.slice(0, comma)
  const mime = (head.match(/^data:([^;,]+)/i) || [])[1] || 'application/octet-stream'
  if (/;base64/i.test(head)) {
    const bin = atob(data.slice(comma + 1))
    const arr = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
    return new Blob([arr], { type: mime })
  }
  return new Blob([decodeURIComponent(data.slice(comma + 1))], { type: mime })
}

// ---- L1 RAM 캐시 (ObjectURL) ----
function assetMemGet(ck) {
  const hit = ASSET_MEM.get(ck)
  if (!hit) return ''
  hit.at = Date.now()
  return hit.url
}

function assetMemSet(ck, url, size) {
  if (!url) return
  ASSET_MEM.set(ck, { url, size: size || 0, at: Date.now() })
  if (ASSET_MEM.size <= ASSET_MEM_LIMIT) return
  const oldest = [...ASSET_MEM.entries()].sort((a, b) => a[1].at - b[1].at)
  const dropCount = ASSET_MEM.size - ASSET_MEM_LIMIT
  for (let i = 0; i < dropCount; i++) {
    const [k, v] = oldest[i]
    try { URL.revokeObjectURL(v.url) } catch { /* ignore */ }
    ASSET_MEM.delete(k)
  }
}

function assetMemClear() {
  for (const v of ASSET_MEM.values()) {
    try { URL.revokeObjectURL(v.url) } catch { /* ignore */ }
  }
  ASSET_MEM.clear()
}

// ---- L2 IndexedDB 캐시 ----
function assetIdb() {
  if (!assetDbP) {
    assetDbP = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB unavailable')); return }
      const r = indexedDB.open(ASSET_IDB_NAME, 1)
      r.onupgradeneeded = () => { r.result.createObjectStore(ASSET_IDB_STORE) }
      r.onerror = () => reject(r.error)
      r.onblocked = () => reject(new Error('blocked'))
      r.onsuccess = () => {
        const db = r.result
        db.onversionchange = db.onclose = () => { db.close(); assetDbP = null }
        resolve(db)
      }
    })
    assetDbP.catch(() => { assetDbP = null })
  }
  return assetDbP
}

const assetIdbKey = (key, docId) => `${docId || (S.doc && S.doc.docId) || 'default'}\n${key}`

async function assetIdbGet(key, docId) {
  try {
    const db = await assetIdb()
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(ASSET_IDB_STORE, 'readonly')
      const req = tx.objectStore(ASSET_IDB_STORE).get(assetIdbKey(key, docId))
      req.onsuccess = () => resolve(req.result && req.result.blob ? req.result.blob : null)
      req.onerror = () => reject(req.error)
    })
  } catch { return null }
}

async function assetIdbPut(key, blob, meta, docId) {
  try {
    const db = await assetIdb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(ASSET_IDB_STORE, 'readwrite')
      tx.objectStore(ASSET_IDB_STORE).put({
        blob, mime: (meta && meta.mime) || blob.type || 'application/octet-stream',
        size: blob.size, at: Date.now(), docId: docId || (S.doc && S.doc.docId) || 'default',
      }, assetIdbKey(key, docId))
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error)
    })
  } catch { /* quota or unavailable */ }
}

async function assetCacheStats(docId) {
  const want = docId || ''
  try {
    const db = await assetIdb()
    return await new Promise((resolve) => {
      let count = 0, bytes = 0
      const tx = db.transaction(ASSET_IDB_STORE, 'readonly')
      const req = tx.objectStore(ASSET_IDB_STORE).openCursor()
      req.onsuccess = () => {
        const cur = req.result
        if (!cur) { resolve({ count, bytes }); return }
        const v = cur.value
        if (!want || (v && v.docId === want)) { count++; bytes += (v && v.size) || 0 }
        cur.continue()
      }
      req.onerror = () => resolve({ count, bytes })
    })
  } catch { return { count: 0, bytes: 0 } }
}

async function assetCacheClear(docId) {
  assetMemClear()
  const want = docId || ''
  try {
    const db = await assetIdb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(ASSET_IDB_STORE, 'readwrite')
      const st = tx.objectStore(ASSET_IDB_STORE)
      if (!want) { st.clear() }
      else {
        const req = st.openCursor()
        req.onsuccess = () => {
          const cur = req.result
          if (!cur) return
          if (cur.value && cur.value.docId === want) cur.delete()
          cur.continue()
        }
      }
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error)
    })
    return true
  } catch { return false }
}

// ---- 읽기 / 쓰기 API ----
function assetBlobUrlSync(key, type) {
  if (!key) return ''
  const data = assetData(key)
  if (data) return data
  return assetMemGet(key + '|' + (type || ''))
}

async function ensureAssetBlob(key, signal) {
  if (!key) return null
  const inline = assetData(key)
  if (inline) return dataUrlToBlob(inline)
  if (ASSET_INFLIGHT.has(key)) return ASSET_INFLIGHT.get(key)
  const p = (async () => {
    const cached = await assetIdbGet(key)
    if (cached) return cached
    const meta = assetMetaOf(key)
    if (!meta) return null
    const candidates = [meta.store, assetActiveStoreName(), 'local', 'onedrive', 'gdrive', 'dav']
    const tried = new Set()
    for (const name of candidates) {
      if (!name || tried.has(name) || !ASSET_BACKENDS[name]) continue
      tried.add(name)
      try {
        const blob = await ASSET_BACKENDS[name].read(meta, key, signal)
        if (blob && blob.size >= 0) {
          await assetIdbPut(key, blob, meta)
          return blob
        }
      } catch (e) {
        if (signal && signal.aborted) return null
        /* try next available backend */
      }
    }
    return null
  })()
  ASSET_INFLIGHT.set(key, p)
  const clear = () => { if (ASSET_INFLIGHT.get(key) === p) ASSET_INFLIGHT.delete(key) }
  p.then(clear, clear)
  return p
}

async function ensureAssetUrl(key, type, signal) {
  if (!key) return ''
  const ck = key + '|' + (type || '')
  const mem = assetMemGet(ck)
  if (mem) return mem
  const blob = await ensureAssetBlob(key, signal)
  if (!blob) return ''
  const out = type ? new Blob([blob], { type }) : blob
  const url = URL.createObjectURL(out)
  assetMemSet(ck, url, blob.size)
  return url
}

async function saveExternalAsset(key, blob, info = {}) {
  const mime = str(info.mime || blob.type) || 'application/octet-stream'
  const ext = assetExtFromMime(mime, info.name)
  const store = assetActiveStoreName()
  const meta = {
    mime, size: blob.size, ext, store: store || 'local',
    ...(info.name ? { name: str(info.name) } : null),
  }
  await assetIdbPut(key, blob, meta)
  if (store && ASSET_BACKENDS[store] && ASSET_BACKENDS[store].write) {
    try {
      const saved = await ASSET_BACKENDS[store].write(key, blob, meta)
      if (saved && saved.ref) meta.ref = saved.ref
      if (saved && saved.path) meta.path = saved.path
    } catch (e) {
      if (typeof toast === 'function') toast(tt('외부 첨부 파일을 올리지 못했습니다. 로컬 캐시에만 보관됩니다.'))
    }
  }
  if (!isObj(S.doc.assetMeta)) S.doc.assetMeta = {}
  S.doc.assetMeta[key] = meta
  return meta
}

// ---- 이미지 지연 로딩 (IntersectionObserver) ----
function ensureImgObserver() {
  if (assetImgObserver || typeof IntersectionObserver === 'undefined') return assetImgObserver
  assetImgObserver = new IntersectionObserver((entries) => {
    for (const ent of entries) {
      if (!ent.isIntersecting) continue
      const img = ent.target
      assetImgObserver.unobserve(img)
      const key = img.dataset.assetKey
      if (!key) continue
      loadLazyImg(img, key)
    }
  }, { rootMargin: '300px 0px' })
  return assetImgObserver
}

function loadLazyImg(img, key) {
  img.classList.add('asset-loading')
  ensureAssetUrl(key).then((url) => {
    img.classList.remove('asset-loading')
    if (url) {
      img.src = url
      img.removeAttribute('data-asset-key')
      img.classList.remove('asset-ph')
    } else {
      img.classList.add('asset-err')
      if (img.parentElement && !img.parentElement.querySelector('.asset-retry')) {
        const meta = assetMetaOf(key)
        const box = h('div', { class: 'img-missing asset-retry' },
          tt('🖼 이미지를 불러올 수 없습니다') + (meta && meta.size ? ` (${fmtBytes(meta.size)})` : ''),
          h('button', { type: 'button', onclick: (e) => {
            e.preventDefault(); e.stopPropagation()
            box.replaceWith(img); img.classList.remove('asset-err'); loadLazyImg(img, key)
          } }, tt('다시 시도')))
        img.replaceWith(box)
      }
    }
  })
}

function observeLazyImg(img, key) {
  const cached = assetMemGet(key + '|')
  if (cached) { img.src = cached; return }
  img.dataset.assetKey = key
  img.classList.add('asset-ph')
  const obs = ensureImgObserver()
  if (obs) obs.observe(img)
  else loadLazyImg(img, key)
}

// ---- 백엔드 1: 로컬 폴더 (File System Access API: assets/) ----
async function pickAssetsDir() {
  if (typeof window.showDirectoryPicker !== 'function') {
    toast(tt('이 브라우저는 로컬 폴더 선택을 지원하지 않습니다.'))
    return null
  }
  try {
    const dir = await window.showDirectoryPicker({ mode: 'readwrite' })
    ASSET_LOCAL.dir = dir
    ASSET_LOCAL.name = dir.name || 'assets'
    toast(tt('첨부 파일 폴더 연결됨: {name}', { name: ASSET_LOCAL.name }))
    return dir
  } catch (e) {
    if (e && e.name === 'AbortError') return null
    toast(tt('첨부 파일 폴더를 열지 못했습니다.'))
    return null
  }
}

async function localAssetsFolder(create) {
  const root = ASSET_LOCAL.dir
  if (!root) return null
  if (root.name && root.name.toLowerCase() === 'assets') return root
  try {
    return await root.getDirectoryHandle('assets', { create: !!create })
  } catch {
    return create ? root : null
  }
}

ASSET_BACKENDS.local = {
  async read(meta, key) {
    const dir = await localAssetsFolder(false)
    if (!dir) return null
    const fname = (meta && meta.path) || assetFileName(key, meta)
    try {
      const fh = await dir.getFileHandle(fname)
      return await fh.getFile()
    } catch {
      if (ASSET_LOCAL.dir && ASSET_LOCAL.dir !== dir) {
        try { const fh = await ASSET_LOCAL.dir.getFileHandle(fname); return await fh.getFile() } catch { return null }
      }
      return null
    }
  },
  async write(key, blob, meta) {
    const dir = await localAssetsFolder(true)
    if (!dir) throw new Error('No local assets folder selected')
    const fname = assetFileName(key, meta)
    const fh = await dir.getFileHandle(fname, { create: true })
    const w = await fh.createWritable()
    await w.write(blob)
    await w.close()
    return { path: fname }
  },
}

// ---- 백엔드 2: Google Drive (drive.file 범위 재사용) ----
const GD_ASSETS_FOLDER_CACHE = new Map() // docId -> folderId

async function gdFindOrCreateFolder(name, parentId) {
  const parts = ["trashed=false", "mimeType='application/vnd.google-apps.folder'", `name='${name.replace(/'/g, "\\'")}'`]
  if (parentId) parts.push(`'${parentId}' in parents`)
  const q = new URLSearchParams({ q: parts.join(' and '), fields: 'files(id,name)', pageSize: '10', spaces: 'drive' })
  const j = (await gdCall(GD_API + '/files?' + q, {}, tt('폴더 확인', null, 'op'))).json() || {}
  if (Array.isArray(j.files) && j.files.length && j.files[0].id) return j.files[0].id
  const meta = { name, mimeType: 'application/vnd.google-apps.folder', ...(parentId ? { parents: [parentId] } : null) }
  const created = (await gdCall(GD_API + '/files?fields=id,name', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(meta),
  }, tt('폴더 만들기', null, 'op'))).json() || {}
  return str(created.id)
}

async function gdAssetsFolderId() {
  const docId = (S.doc && S.doc.docId) || 'default'
  if (GD_ASSETS_FOLDER_CACHE.has(docId)) return GD_ASSETS_FOLDER_CACHE.get(docId)
  if (S.doc && S.doc.assetFolderId) { GD_ASSETS_FOLDER_CACHE.set(docId, S.doc.assetFolderId); return S.doc.assetFolderId }
  const rootId = await gdFindOrCreateFolder('offidia-assets', '')
  const docFolderId = await gdFindOrCreateFolder(docId, rootId)
  if (docFolderId) {
    GD_ASSETS_FOLDER_CACHE.set(docId, docFolderId)
    if (S.doc) S.doc.assetFolderId = docFolderId
  }
  return docFolderId
}

ASSET_BACKENDS.gdrive = {
  async read(meta, key, signal) {
    if (typeof cloudAuth !== 'function' || !cloudAuth('gdrive')) return null
    let id = meta && meta.ref
    if (!id) {
      const folderId = await gdAssetsFolderId()
      const fname = assetFileName(key, meta)
      const q = new URLSearchParams({
        q: `trashed=false and '${folderId}' in parents and name='${fname.replace(/'/g, "\\'")}'`,
        fields: 'files(id,name)', pageSize: '5', spaces: 'drive',
      })
      const j = (await gdCall(GD_API + '/files?' + q, { signal }, tt('첨부 찾기', null, 'op'))).json() || {}
      id = j && Array.isArray(j.files) && j.files[0] && j.files[0].id
      if (id && meta) meta.ref = id
    }
    if (!id) return null
    const res = await gdCall(gdFile(id) + '?alt=media', { timeout: CLOUD_UPLOAD_TIMEOUT, signal, as: 'blob' }, tt('첨부 내려받기', null, 'op'))
    return res.body
  },
  async write(key, blob, meta) {
    if (typeof cloudAuth !== 'function' || !cloudAuth('gdrive')) throw new Error('Not signed in to Google Drive')
    const folderId = await gdAssetsFolderId()
    const fname = assetFileName(key, meta)
    const mime = (meta && meta.mime) || blob.type || 'application/octet-stream'
    const fileMeta = { name: fname, mimeType: mime, parents: [folderId] }
    const url = GD_UP + '/files?fields=id,name,size'
    if (blob.size > GD_SIMPLE_MAX) {
      const start = await gdCall(url + '&uploadType=resumable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime },
        body: JSON.stringify(fileMeta),
      }, tt('첨부 올리기', null, 'op'))
      const uid = start.headers.get('x-guploader-uploadid')
      const loc = start.headers.get('location') || (uid ? url + '&uploadType=resumable&upload_id=' + encodeURIComponent(uid) : '')
      if (!loc) throw new Error('Google Drive did not return upload URL')
      const done = (await gdCall(loc, { method: 'PUT', timeout: CLOUD_UPLOAD_TIMEOUT, headers: { 'Content-Type': mime }, body: blob }, tt('첨부 올리기', null, 'op'))).json() || {}
      return { ref: str(done.id), path: fname }
    }
    const b = 'offidia-asset-' + Math.random().toString(36).slice(2)
    const body = new Blob([
      `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(fileMeta)}\r\n--${b}\r\nContent-Type: ${mime}\r\n\r\n`,
      blob, `\r\n--${b}--\r\n`,
    ])
    const done = (await gdCall(url + '&uploadType=multipart', {
      method: 'POST', timeout: CLOUD_UPLOAD_TIMEOUT,
      headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body,
    }, tt('첨부 올리기', null, 'op'))).json() || {}
    return { ref: str(done.id), path: fname }
  },
}

// ---- 백엔드 3: WebDAV (같은 폴더 아래 assets/) ----
ASSET_BACKENDS.dav = {
  async read(meta, key, signal) {
    if (typeof davUrl !== 'function' || !/^https?:$/.test(location.protocol)) return null
    const fname = (meta && meta.path) || assetFileName(key, meta)
    const base = davUrl().replace(/[^/]*$/, '')
    const res = await fetch(base + 'assets/' + encodeURIComponent(fname), { credentials: 'same-origin', signal })
    if (!res.ok) return null
    return await res.blob()
  },
  async write(key, blob, meta) {
    if (typeof davUrl !== 'function' || !/^https?:$/.test(location.protocol)) throw new Error('Not on HTTP/WebDAV')
    const fname = assetFileName(key, meta)
    const base = davUrl().replace(/[^/]*$/, '')
    const res = await fetch(base + 'assets/' + encodeURIComponent(fname), {
      method: 'PUT', credentials: 'same-origin',
      headers: { 'Content-Type': (meta && meta.mime) || blob.type || 'application/octet-stream' },
      body: blob,
    })
    if (!res.ok) throw new Error('WebDAV asset upload failed: HTTP ' + res.status)
    return { path: fname }
  },
}

// ---- 백엔드 4: OneDrive (앱 폴더 내 offidia-assets/<docId>/) ----
const OD_ASSETS_FOLDER_CACHE = new Map() // docId -> folderId

async function odAssetsFolderId() {
  const docId = (S.doc && S.doc.docId) || 'default'
  if (OD_ASSETS_FOLDER_CACHE.has(docId)) return OD_ASSETS_FOLDER_CACHE.get(docId)
  if (S.doc && S.doc.assetFolderId && S.doc.assetFolderStore === 'onedrive') {
    OD_ASSETS_FOLDER_CACHE.set(docId, S.doc.assetFolderId)
    return S.doc.assetFolderId
  }
  const rootId = await odFindOrCreateFolder('offidia-assets', '')
  const docFolderId = await odFindOrCreateFolder(docId, rootId)
  if (docFolderId) {
    OD_ASSETS_FOLDER_CACHE.set(docId, docFolderId)
    if (S.doc) { S.doc.assetFolderId = docFolderId; S.doc.assetFolderStore = 'onedrive' }
  }
  return docFolderId
}

ASSET_BACKENDS.onedrive = {
  async read(meta, key, signal) {
    if (typeof cloudAuth !== 'function' || !cloudAuth('onedrive')) return null
    let id = meta && meta.ref
    if (!id) {
      const folderId = await odAssetsFolderId()
      const fname = assetFileName(key, meta)
      const j = (await odCall(odItem(folderId) + ':/' + encodeURIComponent(fname) + ':$select=id', { signal }, tt('첨부 찾기', null, 'op'))).json() || {}
      id = j && str(j.id)
      if (id && meta) meta.ref = id
    }
    if (!id) return null
    const res = await odCall(odItem(id) + '/content', { timeout: CLOUD_UPLOAD_TIMEOUT, signal, as: 'blob' }, tt('첨부 내려받기', null, 'op'))
    return res.body
  },
  async write(key, blob, meta) {
    if (typeof cloudAuth !== 'function' || !cloudAuth('onedrive')) throw new Error('Not signed in to OneDrive')
    const folderId = await odAssetsFolderId()
    const fname = assetFileName(key, meta)
    const mime = (meta && meta.mime) || blob.type || 'application/octet-stream'
    const base = odItem(folderId) + ':/' + encodeURIComponent(fname) + ':'
    if (blob.size > OD_SIMPLE_MAX) {
      const done = await odUploadSession(base + '/createUploadSession', blob, mime, '', null)
      return { ref: done.id, path: fname }
    }
    const done = (await odCall(base + '/content', {
      method: 'PUT', timeout: CLOUD_UPLOAD_TIMEOUT,
      headers: { 'Content-Type': mime }, body: blob,
    }, tt('첨부 올리기', null, 'op'))).json() || {}
    return { ref: str(done.id), path: fname }
  },
}

// ---- 로컬 assets/ 폴더 → 클라우드(Google Drive · OneDrive) 일괄 올리기 ----
// Google Drive의 drive.file 범위는 이 앱이 직접 올린 파일만 읽을 수 있으므로,
// 브라우저에서 직접 끌어다 올린 파일 대신 이 버튼으로 올리면 ref(fileId)까지 doc.assetMeta에 기록된다.
let ASSET_MIGRATING = false
async function uploadLocalAssetsToCloud(onProgress) {
  if (ASSET_MIGRATING) return { ok: 0, fail: 0, total: 0 }
  const cloud = typeof F !== 'undefined' && F.handle && (F.handle.cloud === 'gdrive' || F.handle.cloud === 'onedrive') ? F.handle.cloud : ''
  if (!cloud) { toast(tt('먼저 클라우드(Google Drive · OneDrive)에 연결하세요.')); return null }
  if (!ASSET_LOCAL.dir) { toast(tt('먼저 로컬 첨부 폴더(assets/)를 선택하세요.')); return null }
  const backend = ASSET_BACKENDS[cloud]
  const metas = S.doc && S.doc.assetMeta ? Object.entries(S.doc.assetMeta) : []
  const todo = metas.filter(([, m]) => m && (!m.ref || m.store !== cloud))
  if (!todo.length) { toast(tt('올릴 외부 첨부 파일이 없습니다.')); return { ok: 0, fail: 0, total: 0 } }
  ASSET_MIGRATING = true
  let idx = 0, ok = 0, fail = 0
  const total = todo.length
  const worker = async () => {
    for (;;) {
      const i = idx++
      if (i >= total) break
      const [key, meta] = todo[i]
      try {
        const blob = (await ASSET_BACKENDS.local.read(meta, key)) || (await assetIdbGet(key))
        if (!blob) { fail++; continue }
        const saved = await backend.write(key, blob, meta)
        meta.store = cloud
        if (saved && saved.ref) meta.ref = saved.ref
        if (saved && saved.path) meta.path = saved.path
        ok++
        if (ok % 25 === 0 && typeof touched === 'function') touched()
      } catch {
        fail++
      }
      if (onProgress) onProgress(ok + fail, total, ok, fail)
    }
  }
  try {
    await Promise.all([worker(), worker(), worker()])
    if (ok > 0 && typeof touched === 'function') touched()
    if (fail) toast(tt('첨부 {ok}개 올림 · {fail}개 실패 (다시 눌러 이어 올릴 수 있습니다)', { ok, fail }), 8000)
    else toast(tt('첨부 {ok}개를 모두 클라우드에 올렸습니다.', { ok }), 6000)
    return { ok, fail, total }
  } finally {
    ASSET_MIGRATING = false
  }
}


