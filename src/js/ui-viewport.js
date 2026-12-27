// ---- Visible viewport: keep floating UI above the on-screen keyboard ----------
// Mobile browsers and Android WebView shrink or shift the visual viewport when
// the keyboard opens. Layout-viewport metrics (innerHeight / 100vh) then leave
// dropdowns under the keyboard, and the resulting resize/scroll events used to
// dismiss those dropdowns while their text field was focused.
const VIEW_PAD = 8
const TEXT_FIELD_SKIP = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'file', 'hidden', 'image', 'color'])
let viewFrame = 0

/** Visible rectangle in layout-viewport coordinates (visualViewport when present). */
function viewBox() {
  const vv = window.visualViewport
  if (vv && vv.width && vv.height) {
    return { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height }
  }
  return { left: 0, top: 0, width: innerWidth, height: innerHeight, right: innerWidth, bottom: innerHeight }
}
function snapRect(r) {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
}
/** Attach a floater to body without moving an already-mounted node (moving blurs the focused field). */
function mountFloat(el) {
  if (el.parentNode !== document.body) document.body.append(el)
}
function isTextField(el) {
  if (!(el instanceof Element)) return false
  if (el.isContentEditable) return true
  if (el.tagName === 'TEXTAREA') return !el.disabled && !el.readOnly
  if (el.tagName !== 'INPUT') return false
  if (el.disabled || el.readOnly) return false
  return !TEXT_FIELD_SKIP.has((el.type || 'text').toLowerCase())
}
/** True when a floating layer currently holds a focused text field (keyboard is likely open or opening). */
function floatHasTextFocus() {
  const a = document.activeElement
  if (!isTextField(a)) return false
  if (a.classList.contains('menu-filter')) return true
  return !!a.closest('.menu, .dbpop, .texpop, .fmtbar, .lnk-edit')
}
function syncViewCss() {
  const v = viewBox()
  const root = document.documentElement.style
  root.setProperty('--vvh', Math.round(v.height) + 'px')
  root.setProperty('--vvw', Math.round(v.width) + 'px')
  root.setProperty('--vvt', Math.round(v.top) + 'px')
  root.setProperty('--vvl', Math.round(v.left) + 'px')
}
/** Cap size and shift a position:fixed floater so it stays inside the visible viewport. */
function clampFloat(el) {
  if (!el || !el.isConnected) return
  const v = viewBox()
  const maxH = Math.max(80, v.height - VIEW_PAD * 2)
  const maxW = Math.max(80, v.width - VIEW_PAD * 2)
  if (el.offsetHeight > maxH) el.style.maxHeight = maxH + 'px'
  if (el.offsetWidth > maxW) el.style.maxWidth = maxW + 'px'
  const r = el.getBoundingClientRect()
  let top = r.top, left = r.left
  if (r.bottom > v.bottom - VIEW_PAD) top = v.bottom - VIEW_PAD - r.height
  if (top < v.top + VIEW_PAD) top = v.top + VIEW_PAD
  if (r.right > v.right - VIEW_PAD) left = v.right - VIEW_PAD - r.width
  if (left < v.left + VIEW_PAD) left = v.left + VIEW_PAD
  el.style.bottom = ''
  el.style.top = Math.round(top) + 'px'
  el.style.left = Math.round(left) + 'px'
}
function menuAnchorRect() {
  if (typeof selMenu !== 'undefined' && selMenu && selMenu.s && selMenu.s.isConnected) return selMenu.s.getBoundingClientRect()
  if (typeof dtMenu !== 'undefined' && dtMenu && dtMenu.inp && dtMenu.inp.isConnected) return dtMenu.inp.getBoundingClientRect()
  return menu && menu.rect
}
function pinSelMenu() {
  if (typeof selMenu === 'undefined' || !selMenu || !menu || selMenu.m !== menu) return
  const el = menu.el, s = selMenu.s
  if (!el.querySelector('.menu-q') || !s || !s.isConnected) return
  const rect = s.getBoundingClientRect()
  const v = viewBox()
  const bottom = (parseFloat(el.style.top) || el.offsetTop) + el.offsetHeight
  el.style.minWidth = el.offsetWidth + 'px'
  if ((parseFloat(el.style.top) || 0) < rect.top) {
    el.style.top = 'auto'
    el.style.bottom = Math.round(innerHeight - bottom) + 'px'
    // Keep the pinned box inside the visible viewport after the keyboard shrinks it.
    const r = el.getBoundingClientRect()
    if (r.bottom > v.bottom - VIEW_PAD || r.top < v.top + VIEW_PAD) clampFloat(el)
  }
}
function placeBlockCmd() {
  if (typeof blockCmd === 'undefined' || !blockCmd || !blockCmd.input || !blockCmd.input.isConnected) return
  const input = blockCmd.input
  const v = viewBox()
  const r = input.getBoundingClientRect()
  const w = input.offsetWidth || 240
  input.style.left = Math.round(Math.max(v.left + VIEW_PAD, Math.min(r.left, v.right - w - VIEW_PAD))) + 'px'
  input.style.top = Math.round(Math.max(v.top + VIEW_PAD, Math.min(r.top, v.bottom - 48))) + 'px'
  if (menu && menu.el) {
    placePopup(menu.el, input.getBoundingClientRect())
    clampFloat(menu.el)
  }
}
function repositionOpenFloats() {
  syncViewCss()
  if (typeof menu !== 'undefined' && menu && menu.el && menu.el.isConnected) {
    const rect = menuAnchorRect()
    if (rect) placePopup(menu.el, rect)
    pinSelMenu()
    clampFloat(menu.el)
  }
  if (typeof pop !== 'undefined' && pop && pop.el && pop.el.isConnected && pop.anchor) {
    placePop(pop.el, pop.anchor.getBoundingClientRect())
    clampFloat(pop.el)
  }
  if (typeof texPop !== 'undefined' && texPop && texPop.el && texPop.el.isConnected) {
    const rect = texPop.anchor && texPop.anchor.isConnected ? texPop.anchor.getBoundingClientRect() : texPop.rect
    if (rect) placePopup(texPop.el, rect)
    clampFloat(texPop.el)
  }
  placeBlockCmd()
  if (typeof fmtEl !== 'undefined' && fmtEl && fmtEl.isConnected) {
    if (typeof fmtLink !== 'undefined' && fmtLink) clampFloat(fmtEl)
    else if (typeof updateFmt === 'function') updateFmt()
  }
  if (typeof LP !== 'undefined' && LP.edit && LP.edit.box && LP.edit.box.isConnected && LP.a && LP.a.isConnected) {
    placeLinkPop(LP.edit.box, LP.a, LP.y)
    clampFloat(LP.edit.box)
  }
}
/** Viewport changed because of the keyboard (or a similar visual shift): keep focused input dropdowns open. */
function onViewChange() {
  syncViewCss()
  if (!floatHasTextFocus()) return false
  if (viewFrame) cancelAnimationFrame(viewFrame)
  viewFrame = requestAnimationFrame(() => { viewFrame = 0; repositionOpenFloats() })
  repositionOpenFloats()
  return true
}
function viewInit() {
  syncViewCss()
  const on = () => { onViewChange() }
  window.addEventListener('resize', on)
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', on)
    visualViewport.addEventListener('scroll', on)
  }
}
