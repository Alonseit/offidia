// ---- 클라우드 공급자: Microsoft OneDrive (Microsoft Graph + PKCE) ------------------
// 앱 등록: https://entra.microsoft.com → 앱 등록 → 새 등록
//   지원되는 계정 유형: 개인 Microsoft 계정(또는 조직 + 개인)
//   리다이렉트 URI(플랫폼: 단일 페이지 애플리케이션 SPA): docs/onedrive-callback.html을 올린 주소
//   API 권한(위임됨): Files.ReadWrite.AppFolder · offline_access · User.Read
// 로그인: PKCE + fragment 리다이렉트(docs/onedrive-callback.html이 코드를 화면에 표시 → 붙여넣기).
// 범위: 앱 폴더(/me/drive/special/approot)만 사용해 안전하고 간단하다.
// 버전: eTag / cTag. 쓰기는 If-Match로 충돌을 감지한다.
// 올리기: 4MB 이하는 PUT, 넘으면 upload session(createUploadSession)으로 조각 전송.
const OD_AUTH = 'https://login.microsoftonline.com/consumers/oauth2/v2.0'
const OD_GRAPH = 'https://graph.microsoft.com/v1.0'
const OD_SCOPE = 'Files.ReadWrite.AppFolder offline_access User.Read'
const OD_SIMPLE_MAX = 4 * 1024 * 1024
const OD_CHUNK = 10 * 320 * 1024 // 3.2MB (Microsoft Graph 요구: 320KB의 배수)
const OD_DEFAULT_REDIRECT = 'https://alonseit.github.io/offidia/onedrive-callback.html'

function odMeta(m) {
  m = isObj(m) ? m : {}
  const p = isObj(m.parentReference) ? str(m.parentReference.path) : ''
  return {
    id: str(m.id),
    name: str(m.name),
    path: p ? p + '/' + str(m.name) : str(m.name),
    rev: str(m.eTag || m.cTag),
    size: +m.size || 0,
    modified: Date.parse(m.lastModifiedDateTime) || 0,
  }
}

function odErr(res) {
  const j = res.json()
  const e = j && isObj(j.error) ? j.error : {}
  return { code: str(e.code || (j && j.error)), msg: str(e.message || (j && j.error_description)) }
}

function odCheck(res, what) {
  if (res.ok) return res
  const { code, msg } = odErr(res)
  if (res.status === 404 || code === 'itemNotFound') throw cloudError('NotFoundError', tt('OneDrive에서 파일을 찾을 수 없습니다'))
  if (res.status === 412 || code === 'nameAlreadyExists') throw cloudError('ConflictError', tt('OneDrive의 파일이 그 사이 다른 곳에서 바뀌었습니다'))
  if (res.status === 507 || code === 'quotaLimitReached') throw cloudError('QuotaExceededError', tt('OneDrive 저장 공간이 부족합니다'))
  if (res.status === 429 || res.status >= 500) throw cloudError('NetworkError', tt('OneDrive가 잠시 응답하지 않습니다'))
  if (res.status === 403 || code === 'accessDenied') throw cloudError('NotAllowedError', tt('OneDrive 권한이 없습니다') + (msg ? ` (${msg})` : ''))
  throw new Error(tt('OneDrive {what} 실패: HTTP {status}', { what, status: res.status }) + (msg ? ' · ' + msg : ''))
}

async function odCall(url, opt, what) {
  const res = await cloudCall('onedrive', (tok) => cloudFetch(url, {
    ...opt,
    headers: { ...(opt && opt.headers), Authorization: 'Bearer ' + tok },
  }))
  return odCheck(res, what)
}

async function odToken(params, what) {
  const res = await cloudFetch(OD_AUTH + '/token', { method: 'POST', body: new URLSearchParams(params) })
  const j = res.json() || {}
  if (res.ok && j.access_token) return j
  const why = str(j.error_description) || str(j.error)
  if (res.status === 400 || res.status === 401) throw cloudError('NotAllowedError', tt('OneDrive {what} 실패', { what }) + (why ? ` (${why})` : ''))
  throw cloudError('NetworkError', tt('OneDrive {what} 실패 (HTTP {status})', { what, status: res.status }))
}

const odItem = (id) => OD_GRAPH + '/me/drive/items/' + encodeURIComponent(id)

async function odStat(ref, signal) {
  const m = (await odCall(odItem(ref.id) + '?$select=id,name,size,lastModifiedDateTime,eTag,cTag,parentReference', { signal }, tt('파일 정보', null, 'op'))).json()
  return odMeta(m)
}

async function odUploadSession(url, data, mime, rev, onProgress) {
  const headers = { 'Content-Type': 'application/json' }
  const session = (await odCall(url, {
    method: 'POST', headers,
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
  }, tt('이어 올리기', null, 'op'))).json() || {}
  const uploadUrl = str(session.uploadUrl)
  if (!uploadUrl) throw new Error(tt('OneDrive가 업로드 주소를 주지 않았습니다'))
  const blob = typeof data === 'string' ? new Blob([data], { type: mime }) : data
  const total = blob.size
  let off = 0, last = null
  while (off < total) {
    const end = Math.min(total, off + OD_CHUNK)
    const slice = blob.slice(off, end)
    const res = await cloudFetch(uploadUrl, {
      method: 'PUT', timeout: CLOUD_UPLOAD_TIMEOUT,
      headers: { 'Content-Range': `bytes ${off}-${end - 1}/${total}`, 'Content-Type': mime },
      body: slice,
      progress: onProgress ? (sent) => onProgress(off + sent, total) : null,
    })
    odCheck(res, tt('이어 올리기', null, 'op'))
    if (res.status === 200 || res.status === 201) last = res.json()
    off = end
  }
  return odMeta(last || {})
}

async function odFindOrCreateFolder(name, parentId) {
  const parentUrl = parentId ? odItem(parentId) + '/children' : OD_GRAPH + '/me/drive/special/approot/children'
  const j = (await odCall(parentUrl + '?$select=id,name,folder', {}, tt('폴더 확인', null, 'op'))).json() || {}
  const hit = (Array.isArray(j.value) ? j.value : []).find((f) => isObj(f) && f.folder && f.name === name)
  if (hit && hit.id) return str(hit.id)
  const created = (await odCall(parentUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
  }, tt('폴더 만들기', null, 'op'))).json() || {}
  return str(created.id)
}

CLOUD.onedrive = {
  name: 'OneDrive',
  login: 'code',
  where: tt('OneDrive 앱 폴더(Apps › 등록한 앱 이름)'),
  blurb: tt('OneDrive의 앱 폴더에만 접근합니다. 로그인 뒤 콜백 페이지의 코드를 복사해 붙여넣으면 됩니다.'),
  consoleUrl: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
  consoleName: tt('Microsoft Entra 콘솔'),
  fields: [
    { key: 'clientId', label: tt('애플리케이션(클라이언트) ID'), hint: '00000000-0000-0000-0000-000000000000' },
    { key: 'redirectUri', label: tt('리다이렉트 URI'), hint: OD_DEFAULT_REDIRECT },
  ],
  setup: [
    tt('새 앱을 등록하고 리다이렉트 URI(SPA)에 onedrive-callback.html 주소를 추가합니다.'),
    tt('API 권한에서 Files.ReadWrite.AppFolder · offline_access · User.Read(위임됨)를 추가합니다.'),
    tt('클라이언트 ID와 리다이렉트 URI를 아래에 붙여넣습니다.'),
  ],
  fatal401: () => false,
  errText: (res) => odErr(res).msg,
  async authStart(app) {
    const verifier = pkceVerifier()
    let challenge = verifier, method = 'plain'
    if (crypto.subtle) { challenge = await pkceChallenge(verifier); method = 'S256' }
    const redirect = str(app.redirectUri).trim() || OD_DEFAULT_REDIRECT
    const q = new URLSearchParams({
      client_id: app.clientId,
      response_type: 'code',
      redirect_uri: redirect,
      response_mode: 'fragment',
      scope: OD_SCOPE,
      code_challenge: challenge,
      code_challenge_method: method,
    })
    return { verifier, redirect, url: OD_AUTH + '/authorize?' + q }
  },
  async authFinish(app, st, code) {
    const redirect = st.redirect || str(app.redirectUri).trim() || OD_DEFAULT_REDIRECT
    const j = await odToken({
      client_id: app.clientId,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirect,
      code_verifier: st.verifier,
      scope: OD_SCOPE,
    }, tt('로그인', null, 'op'))
    if (!j.refresh_token) throw new Error(tt('OneDrive가 갱신 토큰을 주지 않았습니다'))
    return { refresh: j.refresh_token, access: j.access_token, exp: Date.now() + (+j.expires_in || 3600) * 1000 }
  },
  async refresh(app, refresh) {
    const j = await odToken({
      client_id: app.clientId,
      grant_type: 'refresh_token',
      refresh_token: refresh,
      scope: OD_SCOPE,
    }, tt('토큰 갱신', null, 'op'))
    return { access: j.access_token, exp: Date.now() + (+j.expires_in || 3600) * 1000, ...(j.refresh_token ? { refresh: j.refresh_token } : null) }
  },
  async revoke() { /* Microsoft OAuth2 has no client-side token revoke endpoint for SPA */ },
  async account() {
    const j = (await odCall(OD_GRAPH + '/me?$select=userPrincipalName,mail,displayName', {}, tt('계정 정보', null, 'op'))).json() || {}
    return str(j.mail) || str(j.userPrincipalName) || str(j.displayName)
  },
  async list() {
    const j = (await odCall(OD_GRAPH + '/me/drive/special/approot/children?$select=id,name,size,lastModifiedDateTime,eTag,cTag,file,parentReference', {}, tt('목록', null, 'op'))).json() || {}
    return (Array.isArray(j.value) ? j.value : [])
      .filter((f) => isObj(f) && f.file && /\.html?$/i.test(str(f.name)))
      .map(odMeta)
      .sort((a, b) => b.modified - a.modified)
  },
  stat: odStat,
  async read(ref, known, signal, as, onProgress) {
    const res = await odCall(odItem(ref.id) + '/content', {
      timeout: CLOUD_UPLOAD_TIMEOUT, signal, as, progress: onProgress, size: known && known.size,
    }, tt('내려받기', null, 'op'))
    const m = await odStat(ref, signal)
    return { text: res.body, ...m }
  },
  async write(ref, data, rev, onProgress) {
    const size = utf8Len(data)
    if (size > OD_SIMPLE_MAX) return odUploadSession(odItem(ref.id) + '/createUploadSession', data, 'text/html; charset=UTF-8', rev, onProgress)
    const headers = { 'Content-Type': 'text/html; charset=UTF-8' }
    if (rev) headers['If-Match'] = rev
    return odMeta((await odCall(odItem(ref.id) + '/content', {
      method: 'PUT', timeout: CLOUD_UPLOAD_TIMEOUT, headers, body: data, progress: onProgress,
    }, tt('저장', null, 'op'))).json())
  },
  async create(name, data, onProgress) {
    const enc = encodeURIComponent(name)
    const base = OD_GRAPH + '/me/drive/special/approot:/' + enc + ':'
    if (utf8Len(data) > OD_SIMPLE_MAX) return odUploadSession(base + '/createUploadSession', data, 'text/html; charset=UTF-8', '', onProgress)
    return odMeta((await odCall(base + '/content', {
      method: 'PUT', timeout: CLOUD_UPLOAD_TIMEOUT,
      headers: { 'Content-Type': 'text/html; charset=UTF-8' }, body: data, progress: onProgress,
    }, tt('새 파일 올리기', null, 'op'))).json())
  },
}
