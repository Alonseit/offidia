// ===================================================================
// Split Cloud Sync (Google Drive): doc.json + immutable assets/ + IndexedDB cache
// ===================================================================
// Avoids re-uploading or re-downloading hundreds of MB of embedded images/PDFs
// on every edit or open. Stores inside a Google Drive folder (drive.file scope):
//   offidia-split-<docId>/
//     doc.json         — document JSON without assets (~1-2 MB gzip / ~8.6 MB raw)
//     manifest.json    — { format, version, docId, docFileId, assetsFolderId, assets: { [key]: { id, mime, size, hash } } }
//     assets/<key>     — raw binary decoded asset (immutable, uploaded once, ~25% smaller than base64)
//
// Cached locally in IndexedDB ('offidia-split-assets') so subsequent opens on mobile/desktop
// download only doc.json (skipped if headRevisionId matches) and any assets not yet cached.

const SPLIT_IDB_NAME = 'offidia-split-assets'
const SPLIT_IDB_STORE = 'assets'
const SPLIT_LINK_KEY = () => 'offidia:split-link:' + (S.doc && S.doc.docId ? S.doc.docId : cloudHome)
const SPLIT_FOLDER_MIME = 'application/vnd.google-apps.folder'

const SPLIT_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/svg+xml': 'svg', 'application/pdf': 'pdf', 'audio/wav': 'wav', 'video/webm': 'webm',
  'text/csv': 'csv', 'application/octet-stream': 'bin',
}

function splitIdbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SPLIT_IDB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(SPLIT_IDB_STORE)) db.createObjectStore(SPLIT_IDB_STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function splitIdbGet(key) {
  const db = await splitIdbOpen()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SPLIT_IDB_STORE, 'readonly')
    const req = tx.objectStore(SPLIT_IDB_STORE).get(key)
    req.onsuccess = () => resolve(req.result || null)
    req.onerror = () => reject(req.error)
  })
}

async function splitIdbPut(key, val) {
  const db = await splitIdbOpen()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SPLIT_IDB_STORE, 'readwrite')
    tx.objectStore(SPLIT_IDB_STORE).put(val, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

async function splitIdbDeletePrefix(prefix) {
  const db = await splitIdbOpen()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SPLIT_IDB_STORE, 'readwrite')
    const store = tx.objectStore(SPLIT_IDB_STORE)
    const req = store.openCursor()
    req.onsuccess = () => {
      const cur = req.result
      if (!cur) return
      if (typeof cur.key === 'string' && cur.key.startsWith(prefix)) cur.delete()
      cur.continue()
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

function splitParseDataUrl(dataUrl) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(dataUrl || ''))
  if (!m) return null
  const mime = m[1] || 'application/octet-stream'
  const isB64 = !!m[2]
  const body = m[3] || ''
  let bytes
  if (isB64) {
    const bin = atob(body)
    bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(body))
  }
  return { mime, bytes }
}

function splitBytesToDataUrl(bytes, mime) {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return `data:${mime || 'application/octet-stream'};base64,${btoa(bin)}`
}

function splitAssetHash(dataUrl) {
  return cyrb53(String(dataUrl || '')).toString(36)
}

async function splitGdCreateFolder(name, parentId) {
  const meta = { name, mimeType: SPLIT_FOLDER_MIME, ...(parentId ? { parents: [parentId] } : null) }
  const res = await gdCall(GD_API + '/files?fields=id,name', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(meta),
  }, 'create folder')
  return res.json()
}

async function splitGdFindByName(name, parentId, mimeType) {
  const parts = [`trashed=false`, `name='${String(name).replace(/'/g, "\\'")}'`]
  if (parentId) parts.push(`'${parentId}' in parents`)
  if (mimeType) parts.push(`mimeType='${mimeType}'`)
  const q = new URLSearchParams({ q: parts.join(' and '), fields: `files(${GD_FIELDS})`, pageSize: '10', spaces: 'drive' })
  const j = (await gdCall(GD_API + '/files?' + q, {}, 'find file')).json() || {}
  return Array.isArray(j.files) && j.files.length ? gdMeta(j.files[0]) : null
}

async function splitGdUploadFile(name, parentId, mimeType, body, existingId, onProgress) {
  const meta = existingId ? { name } : { name, mimeType, ...(parentId ? { parents: [parentId] } : null) }
  const isBig = (typeof body === 'string' ? utf8Len(body) : body.size) > GD_SIMPLE_MAX
  const url = existingId
    ? `${GD_UP}/files/${encodeURIComponent(existingId)}?fields=${GD_FIELDS}`
    : `${GD_UP}/files?fields=${GD_FIELDS}`
  const method = existingId ? 'PATCH' : 'POST'
  if (isBig) {
    const start = await gdCall(url + '&uploadType=resumable', {
      method,
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mimeType },
      body: JSON.stringify(meta),
    }, 'resumable upload')
    const uid = start.headers.get('x-guploader-uploadid')
    const loc = start.headers.get('location') || (uid ? url + '&uploadType=resumable&upload_id=' + encodeURIComponent(uid) : '')
    if (!loc) throw new Error('Google Drive did not return a resumable upload location')
    return gdMeta(gdCheck(await cloudFetch(loc, {
      method: 'PUT', timeout: CLOUD_UPLOAD_TIMEOUT, progress: onProgress,
      headers: { 'Content-Type': mimeType }, body,
    }), 'upload').json())
  }
  if (existingId) {
    return gdMeta((await gdCall(url + '&uploadType=media', {
      method: 'PATCH', timeout: CLOUD_UPLOAD_TIMEOUT, progress: onProgress,
      headers: { 'Content-Type': mimeType }, body,
    }, 'update file')).json())
  }
  const b = 'offidia-split-' + Math.random().toString(36).slice(2)
  const multipart = new Blob([
    `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    body,
    `\r\n--${b}--\r\n`,
  ])
  return gdMeta((await gdCall(url + '&uploadType=multipart', {
    method: 'POST', timeout: CLOUD_UPLOAD_TIMEOUT, progress: onProgress,
    headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body: multipart,
  }, 'create file')).json())
}

async function splitGdDownloadText(fileId) {
  const res = await gdCall(`${GD_API}/files/${encodeURIComponent(fileId)}?alt=media`, { timeout: CLOUD_UPLOAD_TIMEOUT }, 'download text')
  return res.body
}

async function splitGdDownloadBytes(fileId) {
  const res = await gdCall(`${GD_API}/files/${encodeURIComponent(fileId)}?alt=media`, { timeout: CLOUD_UPLOAD_TIMEOUT, as: 'blob' }, 'download asset')
  return new Uint8Array(await res.body.arrayBuffer())
}

function splitLink() {
  const l = lsGet(SPLIT_LINK_KEY(), null)
  return isObj(l) && l.folderId ? l : null
}

function splitSaveLink(l) {
  lsSet(SPLIT_LINK_KEY(), l || null)
}

const SPLIT_API = {
  /** Create or reuse offidia-split-<docId>/ on Google Drive and upload doc.json + missing assets. */
  async init(folderName) {
    if (!cloudAuth('gdrive')) throw cloudError('NotAllowedError', 'Sign in to Google Drive first')
    const d = syncStripped(S.doc)
    const docId = d.docId
    const name = folderName || `offidia-split-${docId}`
    let folder = await splitGdFindByName(name, null, SPLIT_FOLDER_MIME)
    if (!folder) folder = await splitGdCreateFolder(name, null)
    let assetsFolder = await splitGdFindByName('assets', folder.id, SPLIT_FOLDER_MIME)
    if (!assetsFolder) assetsFolder = await splitGdCreateFolder('assets', folder.id)
    let manifestFile = await splitGdFindByName('manifest.json', folder.id)
    let docFile = await splitGdFindByName('doc.json', folder.id)
    const existingManifest = manifestFile ? JSON.parse(await splitGdDownloadText(manifestFile.id)) : null
    const link = {
      folderId: folder.id,
      folderName: name,
      assetsFolderId: assetsFolder.id,
      manifestFileId: manifestFile ? manifestFile.id : '',
      docFileId: docFile ? docFile.id : '',
      docId,
      lastRev: '',
      lastDocFp: '',
      remoteAssetCount: existingManifest && existingManifest.assets ? Object.keys(existingManifest.assets).length : 0,
    }
    splitSaveLink(link)
    return SPLIT_API.push({ force: true })
  },

  /** Connect to an existing Google Drive split folder by folderId. */
  async connect(folderId) {
    if (!cloudAuth('gdrive')) throw cloudError('NotAllowedError', 'Sign in to Google Drive first')
    const assetsFolder = await splitGdFindByName('assets', folderId, SPLIT_FOLDER_MIME)
    const manifestFile = await splitGdFindByName('manifest.json', folderId)
    const docFile = await splitGdFindByName('doc.json', folderId)
    if (!assetsFolder || !manifestFile || !docFile) {
      throw new Error('Selected folder is missing assets/, manifest.json, or doc.json')
    }
    const manifest = JSON.parse(await splitGdDownloadText(manifestFile.id))
    const link = {
      folderId,
      assetsFolderId: assetsFolder.id,
      manifestFileId: manifestFile.id,
      docFileId: docFile.id,
      docId: manifest.docId || (S.doc && S.doc.docId) || '',
      lastRev: '',
      lastDocFp: '',
      remoteAssetCount: manifest.assets ? Object.keys(manifest.assets).length : 0,
    }
    splitSaveLink(link)
    return SPLIT_API.pull()
  },

  /** Push only new/changed assets and doc.json to Google Drive. */
  async push(opt = {}) {
    const link = splitLink()
    if (!link) throw new Error('Split cloud sync is not initialized')
    const d = syncStripped(S.doc)
    const docId = d.docId
    const keys = docAssetKeys(d)
    const onProgress = typeof opt.onProgress === 'function' ? opt.onProgress : null

    // Load remote manifest if available
    let manifest = { format: 'offidia/split', version: 1, docId, assetsFolderId: link.assetsFolderId, assets: {} }
    if (link.manifestFileId) {
      try {
        const remote = JSON.parse(await splitGdDownloadText(link.manifestFileId))
        if (isObj(remote) && isObj(remote.assets)) manifest = remote
      } catch { /* start fresh if missing */ }
    }

    // Conflict check on doc.json unless force=true
    if (!opt.force && link.docFileId && link.lastRev) {
      const cur = await gdStat({ id: link.docFileId })
      if (cur.rev !== link.lastRev) {
        throw cloudError('ConflictError', 'Remote doc.json changed on another device; pull before pushing')
      }
    }

    let uploadedAssets = 0
    let manifestDirty = false
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const dataUrl = d.assets[k]
      const hash = splitAssetHash(dataUrl)
      const existing = manifest.assets[k]
      if (existing && existing.id && existing.hash === hash) continue
      const parsed = splitParseDataUrl(dataUrl)
      if (!parsed) continue
      const ext = SPLIT_EXT[parsed.mime] || 'bin'
      const fname = `${k}.${ext}`
      const meta = await splitGdUploadFile(fname, link.assetsFolderId, parsed.mime, parsed.bytes, existing ? existing.id : '')
      manifest.assets[k] = { id: meta.id, name: fname, mime: parsed.mime, size: parsed.bytes.length, hash }
      await splitIdbPut(`${docId}:${k}`, { dataUrl, hash, size: parsed.bytes.length })
      uploadedAssets++
      manifestDirty = true
      if (onProgress) onProgress({ stage: 'asset', done: i + 1, total: keys.length, key: k })
    }

    const docBody = docTextOf(d, [])
    const docFp = mirrorHash(docBody)
    const docMeta = await splitGdUploadFile('doc.json', link.folderId, 'application/json; charset=UTF-8', docBody, link.docFileId)

    let manifestFileId = link.manifestFileId
    if (manifestDirty || !manifestFileId) {
      manifest.docId = docId
      manifest.docFileId = docMeta.id
      manifest.assetsFolderId = link.assetsFolderId
      manifest.updatedAt = new Date().toISOString()
      const mMeta = await splitGdUploadFile('manifest.json', link.folderId, 'application/json; charset=UTF-8', JSON.stringify(manifest), manifestFileId)
      manifestFileId = mMeta.id
    }

    const updated = {
      ...link,
      docId,
      docFileId: docMeta.id,
      manifestFileId,
      lastRev: docMeta.rev,
      lastDocFp: docFp,
      remoteAssetCount: Object.keys(manifest.assets).length,
    }
    splitSaveLink(updated)
    return { uploadedAssets, totalAssets: keys.length, docBytes: utf8Len(docBody), rev: docMeta.rev }
  },

  /** Pull doc.json (skipped if headRevisionId matches) and only assets missing from IndexedDB cache. */
  async pull(opt = {}) {
    const link = splitLink()
    if (!link) throw new Error('Split cloud sync is not initialized')
    const onProgress = typeof opt.onProgress === 'function' ? opt.onProgress : null
    const docStat = await gdStat({ id: link.docFileId })
    if (!opt.force && link.lastRev && docStat.rev === link.lastRev) {
      return { skipped: true, downloadedAssets: 0, rev: docStat.rev }
    }

    const docBody = await splitGdDownloadText(link.docFileId)
    const manifest = JSON.parse(await splitGdDownloadText(link.manifestFileId))
    const remoteAssets = isObj(manifest.assets) ? manifest.assets : {}
    const docId = manifest.docId || link.docId

    const parsedDoc = JSON.parse(docBody)
    const keys = docAssetKeys(parsedDoc)
    const assets = {}
    let downloadedAssets = 0
    let cachedHits = 0

    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const info = remoteAssets[k]
      if (!info || !info.id) continue
      const cacheKey = `${docId}:${k}`
      const cached = await splitIdbGet(cacheKey)
      if (cached && cached.dataUrl && (!info.hash || cached.hash === info.hash)) {
        assets[k] = cached.dataUrl
        cachedHits++
        continue
      }
      const bytes = await splitGdDownloadBytes(info.id)
      const dataUrl = splitBytesToDataUrl(bytes, info.mime)
      await splitIdbPut(cacheKey, { dataUrl, hash: info.hash || splitAssetHash(dataUrl), size: bytes.length })
      assets[k] = dataUrl
      downloadedAssets++
      if (onProgress) onProgress({ stage: 'asset', done: i + 1, total: keys.length, key: k })
    }

    const hydrated = parseDocText(docBody, assets)
    if (!hydrated) throw new Error('Failed to parse remote doc.json')
    window.offidia.loadDoc(hydrated)

    splitSaveLink({
      ...link,
      docId,
      lastRev: docStat.rev,
      lastDocFp: mirrorHash(docBody),
      remoteAssetCount: Object.keys(remoteAssets).length,
    })
    return { skipped: false, downloadedAssets, cachedHits, totalAssets: keys.length, rev: docStat.rev }
  },

  status() {
    const link = splitLink()
    return link ? { connected: true, ...link } : { connected: false }
  },

  async disconnect(clearLocalCache = false) {
    const link = splitLink()
    if (clearLocalCache && link && link.docId) await splitIdbDeletePrefix(`${link.docId}:`)
    splitSaveLink(null)
  },

  async clearCache() {
    const link = splitLink()
    if (link && link.docId) await splitIdbDeletePrefix(`${link.docId}:`)
  },
}

window.offidiaSplit = Object.freeze(SPLIT_API)

function splitSyncMenuItem() {
  const st = SPLIT_API.status()
  return {
    label: 'Split sync (Google Drive)…',
    icon: 'folder',
    hint: st.connected ? `${st.remoteAssetCount || 0} assets · doc.json` : 'doc.json + assets/',
    action: () => void openSplitSyncDialog(),
  }
}

async function openSplitSyncDialog() {
  const loggedIn = !!cloudAuth('gdrive')
  const st = SPLIT_API.status()
  const folderInput = h('input', { type: 'text', placeholder: 'Google Drive folderId…', value: st.connected ? st.folderId : '' })
  const statusEl = h('p', { class: 'x-note' },
    !loggedIn ? 'Primero inicia sesión en Google Drive desde "Conectar a la nube / archivo / WebDAV…".'
      : st.connected ? `Conectado · folderId: ${st.folderId} · assets: ${st.remoteAssetCount || 0} · rev: ${st.lastRev || '—'}`
      : 'Sin conectar. Puedes subir este documento como carpeta (doc.json + assets/) o conectar a un folderId existente.')
  const progressEl = h('p', { class: 'x-note', style: 'min-height:1.2em' }, '')

  const body = h('div', { class: 'x-form cl-form' },
    statusEl,
    h('label', { class: 'cl-field' }, h('span', null, 'Folder ID (para conectar a una carpeta existente)'), folderInput),
    progressEl,
  )

  const actions = !loggedIn
    ? [{ label: 'Cerrar', value: null, primary: true }]
    : st.connected
      ? [
          { label: 'Cerrar', value: null },
          { label: 'Limpiar caché', value: 'clear' },
          { label: 'Desconectar', value: 'disconnect' },
          { label: 'Pull', value: 'pull' },
          { label: 'Push', value: 'push', primary: true },
        ]
      : [
          { label: 'Cerrar', value: null },
          { label: 'Conectar ID', value: 'connect' },
          { label: 'Inicializar y subir', value: 'init', primary: true },
        ]

  const choice = await modal({
    title: 'Split sync · Google Drive (doc.json + assets/)',
    body,
    actions,
  })
  if (!choice) return

  const onProgress = (p) => {
    const msg = `Sincronizando ${p.stage}: ${p.done}/${p.total}…`
    progressEl.textContent = msg
    if (p.done === 1 || p.done % 10 === 0 || p.done === p.total) toast(msg, 2500)
  }

  try {
    if (choice === 'init') {
      toast('Creando carpeta y subiendo doc.json + assets/…', 4000)
      const r = await SPLIT_API.init(undefined)
      toast(`Split sync listo: ${r.uploadedAssets}/${r.totalAssets} assets subidos · doc.json ${(r.docBytes / 1024 / 1024).toFixed(2)} MB`, 6000)
    } else if (choice === 'connect') {
      const id = folderInput.value.trim()
      if (!id) { toast('Introduce un folderId válido', 4000); return }
      toast('Conectando a carpeta de Google Drive…', 4000)
      const r = await SPLIT_API.connect(id)
      toast(r.skipped ? 'Sin cambios en remoto (caché al día)' : `Descargado: ${r.downloadedAssets} assets nuevos · ${r.cachedHits} desde caché`, 6000)
    } else if (choice === 'pull') {
      const r = await SPLIT_API.pull({ onProgress })
      toast(r.skipped ? 'Sin cambios en remoto (0 bytes descargados)' : `Pull completado: ${r.downloadedAssets} assets nuevos · ${r.cachedHits} desde caché`, 6000)
    } else if (choice === 'push') {
      const r = await SPLIT_API.push({ onProgress })
      toast(`Push completado: ${r.uploadedAssets} assets nuevos · doc.json ${(r.docBytes / 1024 / 1024).toFixed(2)} MB`, 6000)
    } else if (choice === 'clear') {
      await SPLIT_API.clearCache()
      toast('Caché local (IndexedDB) limpiada', 4000)
    } else if (choice === 'disconnect') {
      await SPLIT_API.disconnect(false)
      toast('Desconectado de split sync (caché conservada)', 4000)
    }
  } catch (err) {
    toast(`Split sync error: ${err && err.message ? err.message : String(err)}`, 7000)
  }
}
