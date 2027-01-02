// ---- Google Drive incremental sync: sidecar delta patches + periodic compaction --------
// Stores compact JSON deltas in a Drive sidecar file linked via appProperties.offidiaDeltaId
// on the base HTML file. The base HTML remains a valid, standalone offidia document at all times.
//
// Composite revision:
//   baseRev                 (no active sidecar revision)
//   baseRev + ':' + deltaRev (base HTML revision + sidecar revision)
//
// Compaction uploads a full base HTML and resets the sidecar to { empty: true } when:
//   - no cached base snapshot matches baseRev
//   - the document is encrypted (enc)
//   - delta exceeds maxBytes, maxOps, or maxRatio of the base HTML size
const GD_DELTA_CONF = {
  enabled: true,
  maxBytes: 4 * 1024 * 1024,
  maxOps: 50,
  maxRatio: 0.25,
  minRatioBase: 64 * 1024,
}
const GD_DELTA_CACHE = new Map() // baseFileId -> { baseRev, deltaId, deltaRev, baseSize, baseDoc, shell, plugins, seq, ops }
const GD_DELTA_FIELDS = 'id,name,size,modifiedTime,headRevisionId,version,trashed,parents,appProperties'
const GD_DELTA_SUFFIX = '.offidia-delta.json'
const GD_DELTA_MIME = 'application/json'

function gdCompositeRev(baseRev, deltaRev) {
  return deltaRev ? `${baseRev}:${deltaRev}` : str(baseRev)
}
function gdSplitRev(rev) {
  const s = str(rev)
  const i = s.indexOf(':')
  return i >= 0 ? { baseRev: s.slice(0, i), deltaRev: s.slice(i + 1) } : { baseRev: s, deltaRev: '' }
}
/** Clone non-asset document fields while shallow-copying the assets map to avoid duplicating large blobs in memory. */
function gdSnapshotDoc(doc) {
  if (!isObj(doc)) return null
  const { assets, ...rest } = syncStripped(doc)
  const snap = JSON.parse(JSON.stringify(rest))
  snap.assets = assets ? { ...assets } : {}
  return snap
}
/** Compute a compact page- and asset-level delta from baseDoc to curDoc. */
function gdComputeDelta(baseDoc, curDoc, baseRev, seq = 1, ops = 1) {
  const b = syncStripped(baseDoc), c = syncStripped(curDoc)
  const delta = {
    type: 'offidia-delta',
    v: 1,
    baseRev: str(baseRev),
    seq: seq || 1,
    ops: ops || 1,
    updatedAt: Date.now(),
  }
  const meta = {}, delMeta = []
  const bKeys = Object.keys(b).filter((k) => k !== 'pages' && k !== 'assets')
  const cKeys = Object.keys(c).filter((k) => k !== 'pages' && k !== 'assets')
  const cKeySet = new Set(cKeys)
  for (const k of cKeys) {
    if (c[k] === undefined) continue
    if (JSON.stringify(b[k]) !== JSON.stringify(c[k])) meta[k] = JSON.parse(JSON.stringify(c[k]))
  }
  for (const k of bKeys) {
    if (!cKeySet.has(k) || c[k] === undefined) delMeta.push(k)
  }
  if (Object.keys(meta).length) delta.meta = meta
  if (delMeta.length) delta.delMeta = delMeta

  const bPages = Array.isArray(b.pages) ? b.pages : []
  const cPages = Array.isArray(c.pages) ? c.pages : []
  const bPageMap = new Map()
  for (const p of bPages) if (p && p.id) bPageMap.set(p.id, JSON.stringify(p))
  const cIds = [], upsertPages = []
  for (const p of cPages) {
    if (!p || !p.id) continue
    cIds.push(p.id)
    const s = JSON.stringify(p)
    if (bPageMap.get(p.id) !== s) upsertPages.push(JSON.parse(s))
  }
  const cIdSet = new Set(cIds)
  const delPages = bPages.filter((p) => p && p.id && !cIdSet.has(p.id)).map((p) => p.id)
  const bIds = bPages.filter((p) => p && p.id).map((p) => p.id)
  const orderChanged = bIds.length !== cIds.length || bIds.some((id, idx) => id !== cIds[idx])
  if (upsertPages.length) delta.pages = upsertPages
  if (delPages.length) delta.delPages = delPages
  if (orderChanged) delta.pageOrder = cIds

  const bAssets = isObj(b.assets) ? b.assets : {}
  const cAssets = isObj(c.assets) ? c.assets : {}
  const setAssets = {}, delAssets = []
  const cUsed = docAssetKeys(c), bUsed = docAssetKeys(b)
  const cUsedSet = new Set(cUsed)
  for (const k of cUsed) {
    if (bAssets[k] !== cAssets[k]) setAssets[k] = cAssets[k]
  }
  for (const k of bUsed) {
    if (!cUsedSet.has(k)) delAssets.push(k)
  }
  if (Object.keys(setAssets).length) delta.assets = setAssets
  if (delAssets.length) delta.delAssets = delAssets

  return delta
}
/** Apply a delta object onto baseDoc without mutating baseDoc or copying unchanged asset blobs. */
function gdApplyDelta(baseDoc, delta) {
  if (!isObj(baseDoc) || !isObj(delta) || delta.empty) return baseDoc
  const merged = gdSnapshotDoc(baseDoc)
  if (isObj(delta.meta)) {
    for (const [k, v] of Object.entries(delta.meta)) {
      if (k !== 'pages' && k !== 'assets') merged[k] = JSON.parse(JSON.stringify(v))
    }
  }
  if (Array.isArray(delta.delMeta)) {
    for (const k of delta.delMeta) {
      if (k !== 'pages' && k !== 'assets') delete merged[k]
    }
  }
  const pageMap = new Map()
  for (const p of (Array.isArray(merged.pages) ? merged.pages : [])) {
    if (p && p.id) pageMap.set(p.id, p)
  }
  if (Array.isArray(delta.delPages)) {
    for (const id of delta.delPages) pageMap.delete(id)
  }
  if (Array.isArray(delta.pages)) {
    for (const p of delta.pages) {
      if (p && p.id) pageMap.set(p.id, JSON.parse(JSON.stringify(p)))
    }
  }
  if (Array.isArray(delta.pageOrder)) {
    const ordered = []
    const seen = new Set()
    for (const id of delta.pageOrder) {
      const p = pageMap.get(id)
      if (p && !seen.has(id)) { ordered.push(p); seen.add(id) }
    }
    for (const [id, p] of pageMap.entries()) {
      if (!seen.has(id)) ordered.push(p)
    }
    merged.pages = ordered
  } else {
    merged.pages = [...pageMap.values()]
  }
  if (Array.isArray(delta.delAssets)) {
    for (const k of delta.delAssets) delete merged.assets[k]
  }
  if (isObj(delta.assets)) {
    for (const [k, v] of Object.entries(delta.assets)) merged.assets[k] = v
  }
  return merged
}
function gdShouldUseDelta(deltaJson, baseSize, ops) {
  if (!GD_DELTA_CONF.enabled) return false
  if (ops > GD_DELTA_CONF.maxOps) return false
  const len = utf8Len(deltaJson)
  if (len > GD_DELTA_CONF.maxBytes) return false
  if (baseSize > 0 && len > Math.max(GD_DELTA_CONF.minRatioBase, Math.floor(baseSize * GD_DELTA_CONF.maxRatio))) return false
  return true
}
function gdDeltaIdOf(rawMeta) {
  return isObj(rawMeta) && isObj(rawMeta.appProperties) ? str(rawMeta.appProperties.offidiaDeltaId) : ''
}
function gdDeltaNameFor(baseName) {
  const n = str(baseName) || 'offidia.html'
  return n.replace(/\.html?$/i, '') + GD_DELTA_SUFFIX
}
async function gdStatRaw(id, signal) {
  const m = (await gdCall(gdFile(id) + '?fields=' + GD_DELTA_FIELDS, { signal }, tt('파일 정보', null, 'op'))).json()
  if (!isObj(m) || m.trashed) throw cloudError('NotFoundError', tt('Google Drive에서 파일을 찾을 수 없습니다(휴지통?)'))
  return m
}
async function gdStatDeltaSafe(deltaId, signal) {
  if (!deltaId) return null
  try { return await gdStatRaw(deltaId, signal) } catch (e) {
    if (e && e.name === 'NotFoundError') return null
    throw e
  }
}
async function gdReadDeltaJson(deltaId, signal) {
  const res = await gdCall(gdFile(deltaId) + '?alt=media', { timeout: CLOUD_TIMEOUT, signal }, tt('내려받기', null, 'op'))
  const j = res.json()
  return isObj(j) && j.type === 'offidia-delta' && j.v === 1 ? j : null
}
async function gdWriteBaseContent(ref, text, onProgress) {
  const url = GD_UP + '/files/' + encodeURIComponent(ref.id) + '?fields=' + GD_DELTA_FIELDS
  if (utf8Len(text) > GD_SIMPLE_MAX) return gdResumable('PATCH', url + '&uploadType=resumable', {}, text, onProgress)
  return (await gdCall(url + '&uploadType=media', { method: 'PATCH', timeout: CLOUD_UPLOAD_TIMEOUT, progress: onProgress, headers: { 'Content-Type': 'text/html; charset=UTF-8' }, body: text }, tt('저장', null, 'op'))).json()
}
async function gdWriteDeltaContent(deltaId, jsonText, onProgress) {
  const url = GD_UP + '/files/' + encodeURIComponent(deltaId) + '?fields=' + GD_DELTA_FIELDS
  if (utf8Len(jsonText) > GD_SIMPLE_MAX) return gdResumable('PATCH', url + '&uploadType=resumable', {}, jsonText, onProgress)
  return (await gdCall(url + '&uploadType=media', { method: 'PATCH', timeout: CLOUD_UPLOAD_TIMEOUT, progress: onProgress, headers: { 'Content-Type': GD_DELTA_MIME + '; charset=UTF-8' }, body: jsonText }, tt('저장', null, 'op'))).json()
}
async function gdCreateDeltaFile(baseRef, jsonText, onProgress, baseRaw) {
  const parents = isObj(baseRaw) && Array.isArray(baseRaw.parents) && baseRaw.parents.length ? [str(baseRaw.parents[0])] : undefined
  const meta = {
    name: gdDeltaNameFor(baseRef.name),
    mimeType: GD_DELTA_MIME,
    ...(parents ? { parents } : null),
    appProperties: { offidiaDeltaFor: str(baseRef.id) },
  }
  const url = GD_UP + '/files?fields=' + GD_DELTA_FIELDS
  let created
  if (utf8Len(jsonText) > GD_SIMPLE_MAX) {
    created = await gdResumable('POST', url + '&uploadType=resumable', meta, jsonText, onProgress)
  } else {
    const b = 'offidia-delta-' + Math.random().toString(36).slice(2)
    const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${GD_DELTA_MIME}; charset=UTF-8\r\n\r\n`, jsonText, `\r\n--${b}--\r\n`])
    created = (await gdCall(url + '&uploadType=multipart', { method: 'POST', timeout: CLOUD_UPLOAD_TIMEOUT, progress: onProgress, headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body }, tt('새 파일 올리기', null, 'op'))).json()
  }
  if (!isObj(created) || !created.id) throw new Error('Failed to create Google Drive delta sidecar')
  await gdCall(gdFile(baseRef.id) + '?fields=' + GD_DELTA_FIELDS, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ appProperties: { offidiaDeltaId: str(created.id) } }),
  }, tt('저장', null, 'op'))
  return created
}
function gdMetaWithDelta(baseRaw, deltaRaw) {
  const bm = gdMeta(baseRaw)
  if (!deltaRaw) return bm
  const dm = gdMeta(deltaRaw)
  return {
    id: bm.id,
    name: bm.name,
    rev: gdCompositeRev(bm.rev, dm.rev),
    size: bm.size + dm.size,
    modified: Math.max(bm.modified, dm.modified),
    deltaId: dm.id,
    deltaRev: dm.rev,
    baseRev: bm.rev,
    baseSize: bm.size,
  }
}
async function gdDeltaStat(ref, signal) {
  const baseRaw = await gdStatRaw(ref.id, signal)
  const deltaId = gdDeltaIdOf(baseRaw)
  const deltaRaw = deltaId ? await gdStatDeltaSafe(deltaId, signal) : null
  return { meta: gdMetaWithDelta(baseRaw, deltaRaw), baseRaw, deltaRaw }
}
async function gdCacheFromHtml(fileId, baseRev, baseSize, htmlOrBlob, deltaId, deltaRev, seq = 0, ops = 0) {
  try {
    const r = await readDocRaw(htmlOrBlob, { assets: true })
    if (!r || !r.body || encIs(r.body)) { GD_DELTA_CACHE.delete(fileId); return null }
    const baseDoc = parseDocText(r.body, r.assets)
    if (!baseDoc) { GD_DELTA_CACHE.delete(fileId); return null }
    const entry = {
      baseRev,
      deltaId: str(deltaId),
      deltaRev: str(deltaRev),
      baseSize: +baseSize || 0,
      baseDoc: gdSnapshotDoc(baseDoc),
      shell: r.shell,
      plugins: r.plugins || [],
      seq,
      ops,
    }
    GD_DELTA_CACHE.set(fileId, entry)
    return entry
  } catch {
    GD_DELTA_CACHE.delete(fileId)
    return null
  }
}
async function gdDeltaRead(ref, known, signal, as, onProgress) {
  let want = known && known.rev, size = known && known.size
  for (let i = 0; ; i++) {
    const st = await gdDeltaStat(ref, signal)
    const bm = gdMeta(st.baseRaw)
    const deltaId = st.deltaRaw ? str(st.deltaRaw.id) : ''
    const deltaRev = st.deltaRaw ? gdMeta(st.deltaRaw).rev : ''
    let delta = null
    if (deltaId) {
      try { delta = await gdReadDeltaJson(deltaId, signal) } catch { delta = null }
    }
    const validDelta = delta && !delta.empty && str(delta.baseRev) === bm.rev
    let outBody = null
    if (validDelta) {
      let cache = GD_DELTA_CACHE.get(ref.id)
      if (!cache || cache.baseRev !== bm.rev || !cache.baseDoc || !cache.shell) {
        const baseRes = await gdCall(gdFile(ref.id) + '?alt=media', { timeout: CLOUD_UPLOAD_TIMEOUT, signal, as, progress: onProgress, size: bm.size }, tt('내려받기', null, 'op'))
        cache = await gdCacheFromHtml(ref.id, bm.rev, bm.size, baseRes.body, deltaId, deltaRev, +delta.seq || 0, +delta.ops || 0)
      }
      if (cache && cache.baseDoc && cache.shell) {
        cache.deltaId = deltaId
        cache.deltaRev = deltaRev
        cache.seq = +delta.seq || 0
        cache.ops = +delta.ops || 0
        const merged = gdApplyDelta(cache.baseDoc, delta)
        const built = docOut(cache.shell, merged, cache.plugins, null)
        outBody = as === 'blob' ? await docOutData(built) : docOutText(built)
      }
    }
    if (outBody === null) {
      const baseRes = await gdCall(gdFile(ref.id) + '?alt=media', { timeout: CLOUD_UPLOAD_TIMEOUT, signal, as, progress: onProgress, size: bm.size || size }, tt('내려받기', null, 'op'))
      await gdCacheFromHtml(ref.id, bm.rev, bm.size, baseRes.body, deltaId, deltaRev, 0, 0)
      outBody = baseRes.body
    }
    const after = await gdDeltaStat(ref, signal)
    if (!want || after.meta.rev === want || i >= 2) return { text: outBody, ...after.meta }
    want = after.meta.rev
    size = after.meta.size
  }
}
async function gdDeltaWrite(ref, text, rev, onProgress, out) {
  const { baseRev: wantBaseRev, deltaRev: wantDeltaRev } = gdSplitRev(rev)
  const st = await gdDeltaStat(ref)
  const bm = gdMeta(st.baseRaw)
  const curDeltaId = st.deltaRaw ? str(st.deltaRaw.id) : ''
  const curDeltaRev = st.deltaRaw ? gdMeta(st.deltaRaw).rev : ''
  if (rev) {
    if (bm.rev !== wantBaseRev || (wantDeltaRev && curDeltaRev !== wantDeltaRev)) {
      throw cloudError('ConflictError', tt('Google Drive의 파일이 그 사이 다른 곳에서 바뀌었습니다'))
    }
  }
  const canDelta = GD_DELTA_CONF.enabled && out && !out.enc && out.doc && isObj(out.doc)
  let saveDoc = canDelta ? out.doc : null
  let extChanged = false
  if (canDelta && typeof gdExternalizeDocAssets === 'function') {
    const ext = await gdExternalizeDocAssets(ref, st.baseRaw, out.doc, onProgress)
    if (ext && ext.doc) {
      saveDoc = ext.doc
      extChanged = !!ext.changed
    }
  }
  const cache = GD_DELTA_CACHE.get(ref.id)
  if (canDelta && saveDoc && cache && cache.baseRev === bm.rev && cache.baseDoc) {
    const nextSeq = (cache.seq || 0) + 1
    const nextOps = (cache.ops || 0) + 1
    const delta = gdComputeDelta(cache.baseDoc, saveDoc, bm.rev, nextSeq, nextOps)
    const deltaJson = JSON.stringify(delta)
    if (gdShouldUseDelta(deltaJson, cache.baseSize || bm.size, nextOps)) {
      const savedDelta = curDeltaId
        ? await gdWriteDeltaContent(curDeltaId, deltaJson, onProgress)
        : await gdCreateDeltaFile(ref, deltaJson, onProgress, st.baseRaw)
      cache.deltaId = str(savedDelta.id)
      cache.deltaRev = gdMeta(savedDelta).rev
      cache.seq = nextSeq
      cache.ops = nextOps
      return gdMetaWithDelta(st.baseRaw, savedDelta)
    }
  }
  // Full base upload (initial save without cache, encrypted doc, or compaction threshold reached)
  let saveText = text
  if (extChanged && saveDoc && typeof docOut === 'function' && typeof docOutData === 'function') {
    const rebuilt = docOut(out.shell, saveDoc, PLG.list ? [...PLG.list] : [], null)
    saveText = await docOutData(rebuilt)
  }
  const savedBase = await gdWriteBaseContent(ref, saveText, onProgress)
  const newBaseMeta = gdMeta(savedBase)
  let resetDelta = null
  if (curDeltaId) {
    const emptyJson = JSON.stringify({ type: 'offidia-delta', v: 1, baseRev: newBaseMeta.rev, seq: 0, ops: 0, empty: true, updatedAt: Date.now() })
    try { resetDelta = await gdWriteDeltaContent(curDeltaId, emptyJson) } catch { resetDelta = null }
  }
  if (saveDoc) {
    GD_DELTA_CACHE.set(ref.id, {
      baseRev: newBaseMeta.rev,
      deltaId: resetDelta ? str(resetDelta.id) : curDeltaId,
      deltaRev: resetDelta ? gdMeta(resetDelta).rev : '',
      baseSize: newBaseMeta.size,
      baseDoc: gdSnapshotDoc(saveDoc),
      shell: out.shell,
      plugins: PLG.list ? [...PLG.list] : [],
      seq: 0,
      ops: 0,
    })
  } else {
    GD_DELTA_CACHE.delete(ref.id)
  }
  return gdMetaWithDelta(savedBase, resetDelta)
}
