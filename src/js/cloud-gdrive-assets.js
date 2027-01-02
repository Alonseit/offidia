// ---- Google Drive external assets folder: stores images, PDFs, and files in Drive assets/ ----
// Keeps Recursos.html and Recursos.offidia-delta.json lightweight forever (text + tiny refs).
//
// In saved Drive HTML / delta JSON:
//   assets[key] = "gdrive-asset:<driveFileId>"
//
// In Google Drive:
//   <same folder as base HTML>/assets/<key>.<ext>   (raw binary with original MIME type)
//   baseFile.appProperties.offidiaAssetsFolderId = "<assetsFolderId>"
//
// In the browser:
//   - Uploaded/downloaded assets are cached in memory (GD_ASSET_BY_ID / GD_ASSET_BY_KEY)
//     and persisted across tab closes in IndexedDB ("offidia-gdrive-assets").
//   - Images/files are fetched lazily on demand only when a page renders them via assetData(key).
const GD_ASSET_PREFIX = 'gdrive-asset:'
const GD_ASSET_FOLDER_NAME = 'assets'
const GD_ASSET_DB_NAME = 'offidia-gdrive-assets'
const GD_ASSET_DB_STORE = 'files'
const GD_ASSET_ENABLED = true

const GD_ASSET_BY_ID = new Map()      // driveFileId -> dataUrl
const GD_ASSET_BY_KEY = new Map()     // assetKey -> { fileId, data }
const GD_ASSET_LOADING = new Map()    // driveFileId -> Promise<string>
const GD_ASSET_FOLDER_CACHE = new Map() // baseFileId -> folderId
let gdAssetIdbPromise = null
let gdAssetRenderTimer = 0

function gdIsAssetRef(v) {
  return typeof v === 'string' && v.startsWith(GD_ASSET_PREFIX)
}
function gdAssetFileIdOf(v) {
  return gdIsAssetRef(v) ? v.slice(GD_ASSET_PREFIX.length).trim() : ''
}
function gdAssetsFolderIdOf(rawMeta) {
  return isObj(rawMeta) && isObj(rawMeta.appProperties) ? str(rawMeta.appProperties.offidiaAssetsFolderId) : ''
}
function gdExtForMime(mime) {
  const m = str(mime).toLowerCase().split(';')[0].trim()
  const map = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/avif': 'avif',
    'application/pdf': 'pdf',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'text/plain': 'txt',
    'application/json': 'json',
    'font/woff2': 'woff2',
    'font/woff': 'woff',
    'font/ttf': 'ttf',
  }
  return map[m] || 'bin'
}
function gdDataUrlToBlob(dataUrl) {
  const s = str(dataUrl)
  if (!s.startsWith('data:')) {
    return { mime: 'text/plain; charset=UTF-8', blob: new Blob([s], { type: 'text/plain; charset=UTF-8' }) }
  }
  const comma = s.indexOf(',')
  if (comma < 0) return { mime: 'application/octet-stream', blob: new Blob([s], { type: 'application/octet-stream' }) }
  const head = s.slice(5, comma)
  const payload = s.slice(comma + 1)
  const isBase64 = /;base64$/i.test(head)
  const mime = (isBase64 ? head.slice(0, -7) : head) || 'application/octet-stream'
  if (isBase64) {
    const bin = atob(payload)
    const u8 = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
    return { mime, blob: new Blob([u8], { type: mime }) }
  }
  return { mime, blob: new Blob([decodeURIComponent(payload)], { type: mime }) }
}
function gdBlobToDataUrl(blob, fallbackMime) {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => {
      let res = str(r.result)
      if (fallbackMime && /^data:application\/octet-stream;/i.test(res) && fallbackMime !== 'application/octet-stream') {
        res = 'data:' + fallbackMime + res.slice('data:application/octet-stream'.length)
      }
      resolve(res)
    }
    r.onerror = () => reject(r.error || new Error('Failed to read asset blob'))
    r.readAsDataURL(blob)
  })
}

// ---- IndexedDB persistent cache ----
function gdAssetDb() {
  if (gdAssetIdbPromise) return gdAssetIdbPromise
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  gdAssetIdbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(GD_ASSET_DB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(GD_ASSET_DB_STORE)) db.createObjectStore(GD_ASSET_DB_STORE)
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return gdAssetIdbPromise
}
async function gdAssetCacheGet(fileId) {
  if (GD_ASSET_BY_ID.has(fileId)) return GD_ASSET_BY_ID.get(fileId)
  const db = await gdAssetDb()
  if (!db) return ''
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(GD_ASSET_DB_STORE, 'readonly')
      const req = tx.objectStore(GD_ASSET_DB_STORE).get(fileId)
      req.onsuccess = () => {
        const v = typeof req.result === 'string' ? req.result : ''
        if (v) GD_ASSET_BY_ID.set(fileId, v)
        resolve(v)
      }
      req.onerror = () => resolve('')
    } catch {
      resolve('')
    }
  })
}
async function gdAssetCacheSet(fileId, dataUrl) {
  if (!fileId || !dataUrl) return
  GD_ASSET_BY_ID.set(fileId, dataUrl)
  const db = await gdAssetDb()
  if (!db) return
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(GD_ASSET_DB_STORE, 'readwrite')
      tx.objectStore(GD_ASSET_DB_STORE).put(dataUrl, fileId)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
}

// ---- Lazy resolution on render ----
function gdAssetScheduleRender() {
  if (gdAssetRenderTimer) return
  gdAssetRenderTimer = setTimeout(() => {
    gdAssetRenderTimer = 0
    if (typeof renderPage === 'function' && typeof S !== 'undefined' && S && S.doc) {
      try { renderPage() } catch { /* ignore render errors while switching pages */ }
    }
  }, 60)
}
async function gdFetchAsset(key, fileId) {
  if (!fileId) return ''
  if (GD_ASSET_LOADING.has(fileId)) return GD_ASSET_LOADING.get(fileId)
  const p = (async () => {
    try {
      let data = await gdAssetCacheGet(fileId)
      if (!data) {
        const res = await gdCall(gdFile(fileId) + '?alt=media', { timeout: CLOUD_UPLOAD_TIMEOUT, as: 'blob' }, tt('내려받기', null, 'op'))
        const mime = res.headers && typeof res.headers.get === 'function' ? str(res.headers.get('content-type')).split(';')[0].trim() : ''
        data = res.body instanceof Blob ? await gdBlobToDataUrl(res.body, mime) : str(res.body)
        if (data) await gdAssetCacheSet(fileId, data)
      }
      if (data) {
        GD_ASSET_BY_KEY.set(key, { fileId, data })
        if (typeof S !== 'undefined' && S && S.doc && S.doc.assets && gdIsAssetRef(S.doc.assets[key])) {
          S.doc.assets[key] = data
        }
        gdAssetScheduleRender()
      }
      return data
    } catch (e) {
      console.warn('[offidia] failed to load Drive asset', key, fileId, e && e.message)
      return ''
    } finally {
      GD_ASSET_LOADING.delete(fileId)
    }
  })()
  GD_ASSET_LOADING.set(fileId, p)
  return p
}
/** Called synchronously from assetData(key): returns cached data URL immediately or triggers lazy Drive fetch. */
function gdAssetResolve(key, val) {
  if (!gdIsAssetRef(val)) return val
  const fileId = gdAssetFileIdOf(val)
  if (!fileId) return ''
  if (GD_ASSET_BY_ID.has(fileId)) {
    const data = GD_ASSET_BY_ID.get(fileId)
    GD_ASSET_BY_KEY.set(key, { fileId, data })
    if (typeof S !== 'undefined' && S && S.doc && S.doc.assets && S.doc.assets[key] === val) {
      S.doc.assets[key] = data
    }
    return data
  }
  void gdFetchAsset(key, fileId)
  return ''
}

// ---- Drive assets folder & upload ----
async function gdEnsureAssetsFolder(baseRef, baseRaw) {
  let folderId = gdAssetsFolderIdOf(baseRaw) || GD_ASSET_FOLDER_CACHE.get(baseRef.id) || ''
  if (folderId) {
    try {
      const m = (await gdCall(gdFile(folderId) + '?fields=id,name,mimeType,trashed', {}, tt('파일 정보', null, 'op'))).json()
      if (isObj(m) && !m.trashed && m.id) {
        GD_ASSET_FOLDER_CACHE.set(baseRef.id, str(m.id))
        return str(m.id)
      }
    } catch (e) {
      if (!e || e.name !== 'NotFoundError') throw e
    }
  }
  const parents = isObj(baseRaw) && Array.isArray(baseRaw.parents) && baseRaw.parents.length ? [str(baseRaw.parents[0])] : undefined
  const meta = {
    name: GD_ASSET_FOLDER_NAME,
    mimeType: 'application/vnd.google-apps.folder',
    ...(parents ? { parents } : null),
    appProperties: { offidiaAssetsFor: str(baseRef.id) },
  }
  const created = (await gdCall(GD_API + '/files?fields=id,name,parents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(meta),
  }, tt('새 파일 올리기', null, 'op'))).json()
  if (!isObj(created) || !created.id) throw new Error('Failed to create Google Drive assets folder')
  folderId = str(created.id)
  GD_ASSET_FOLDER_CACHE.set(baseRef.id, folderId)
  await gdCall(gdFile(baseRef.id) + '?fields=id,appProperties', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ appProperties: { offidiaAssetsFolderId: folderId } }),
  }, tt('저장', null, 'op'))
  if (isObj(baseRaw)) {
    baseRaw.appProperties = { ...(isObj(baseRaw.appProperties) ? baseRaw.appProperties : {}), offidiaAssetsFolderId: folderId }
  }
  return folderId
}
async function gdUploadAssetFile(folderId, key, dataUrl, onProgress) {
  const { mime, blob } = gdDataUrlToBlob(dataUrl)
  const ext = gdExtForMime(mime)
  const name = `${fileSafe ? fileSafe(key) : key}.${ext}`
  const meta = {
    name,
    mimeType: mime,
    parents: [folderId],
    appProperties: { offidiaAssetKey: str(key) },
  }
  const url = GD_UP + '/files?fields=id,name,size,mimeType'
  let created
  if (blob.size > GD_SIMPLE_MAX) {
    const start = await gdCall(url + '&uploadType=resumable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime },
      body: JSON.stringify(meta),
    }, tt('이어 올리기', null, 'op'))
    const uid = start.headers.get('x-guploader-uploadid')
    const loc = start.headers.get('location') || (uid ? url + '&uploadType=resumable&upload_id=' + encodeURIComponent(uid) : '')
    if (!loc) throw new Error('Google Drive did not return resumable upload URL for asset')
    created = gdCheck(await cloudFetch(loc, { method: 'PUT', timeout: CLOUD_UPLOAD_TIMEOUT, progress: onProgress, headers: { 'Content-Type': mime }, body: blob }), tt('이어 올리기', null, 'op')).json()
  } else {
    const b = 'offidia-asset-' + Math.random().toString(36).slice(2)
    const body = new Blob([
      `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${mime}\r\n\r\n`,
      blob,
      `\r\n--${b}--\r\n`,
    ])
    created = (await gdCall(url + '&uploadType=multipart', {
      method: 'POST',
      timeout: CLOUD_UPLOAD_TIMEOUT,
      progress: onProgress,
      headers: { 'Content-Type': 'multipart/related; boundary=' + b },
      body,
    }, tt('새 파일 올리기', null, 'op'))).json()
  }
  if (!isObj(created) || !created.id) throw new Error('Failed to upload Google Drive asset: ' + key)
  return str(created.id)
}
/**
 * Replaces raw data-URL assets in a shallow copy of doc with "gdrive-asset:<fileId>" references,
 * uploading only new/changed assets into the Drive assets/ folder once.
 * Returns { doc: extDoc, changed: boolean }.
 */
async function gdExternalizeDocAssets(baseRef, baseRaw, doc, onProgress) {
  if (!GD_ASSET_ENABLED || !isObj(doc) || !isObj(doc.assets)) return { doc, changed: false }
  const keys = docAssetKeys(doc)
  if (!keys.length) return { doc, changed: false }
  const toUpload = []
  const nextAssets = { ...doc.assets }
  let changed = false
  for (const k of keys) {
    const v = doc.assets[k]
    if (!v || gdIsAssetRef(v)) continue
    const known = GD_ASSET_BY_KEY.get(k)
    if (known && known.data === v && known.fileId) {
      nextAssets[k] = GD_ASSET_PREFIX + known.fileId
      changed = true
    } else {
      toUpload.push([k, v])
    }
  }
  if (toUpload.length) {
    const folderId = await gdEnsureAssetsFolder(baseRef, baseRaw)
    for (const [k, v] of toUpload) {
      const fileId = await gdUploadAssetFile(folderId, k, v, onProgress)
      GD_ASSET_BY_KEY.set(k, { fileId, data: v })
      await gdAssetCacheSet(fileId, v)
      nextAssets[k] = GD_ASSET_PREFIX + fileId
      changed = true
    }
  }
  if (!changed) return { doc, changed: false }
  return { doc: { ...doc, assets: nextAssets }, changed: true }
}
