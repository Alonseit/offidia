// Dropdowns that focus a text field must stay open and inside the visual viewport
// when the on-screen keyboard shrinks the visible area (resize / visualViewport).
const H = require('./lib/harness'), { ok } = H

;(async () => {
  const { browser, page, errs } = await H.open({ hash: '#p/p-help-tasks', edit: true, viewport: { width: 390, height: 844 } })
  const sleep = (ms) => page.waitForTimeout(ms)
  const hideSide = () => page.evaluate(() => document.body.classList.add('side-hidden'))
  await hideSide()
  await sleep(200)

  const state = (sel) => page.evaluate((s) => {
    const el = document.querySelector(s)
    const vv = window.visualViewport
    const top = vv ? vv.offsetTop : 0
    const left = vv ? vv.offsetLeft : 0
    const bottom = top + (vv ? vv.height : innerHeight)
    const right = left + (vv ? vv.width : innerWidth)
    const r = el && el.getBoundingClientRect()
    const active = document.activeElement
    return {
      open: !!el,
      focused: !!(active && el && (el.contains(active) || active.classList.contains('menu-filter'))),
      field: active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') ? (active.className || active.tagName) : (active && active.className) || '',
      top: r ? r.top : null, bottom: r ? r.bottom : null, left: r ? r.left : null, right: r ? r.right : null,
      visTop: top, visBottom: bottom, visLeft: left, visRight: right,
      inView: !!(r && r.top >= top - 1 && r.bottom <= bottom + 1 && r.left >= left - 1 && r.right <= right + 1),
      height: r ? r.height : 0,
    }
  }, sel)

  const closeAll = async () => {
    for (let i = 0; i < 5; i++) { await page.keyboard.press('Escape'); await sleep(40) }
    await hideSide()
    await sleep(80)
  }

  const shrinkKeyboard = async (height) => {
    await page.setViewportSize({ width: 390, height })
    await page.evaluate(() => {
      window.dispatchEvent(new Event('resize'))
      if (window.visualViewport) {
        visualViewport.dispatchEvent(new Event('resize'))
        visualViewport.dispatchEvent(new Event('scroll'))
      }
    })
    await sleep(80)
  }

  const restore = async () => {
    await page.setViewportSize({ width: 390, height: 844 })
    await sleep(80)
  }

  const keepOpen = async (name, sel, open, fieldSel) => {
    await restore()
    await closeAll()
    await open()
    await sleep(120)
    const before = await state(sel)
    ok(before.open, `${name}: opens`, before)
    const field = await page.evaluate(({ s, f }) => {
      const input = (f && document.querySelector(f)) || (() => {
        const root = document.querySelector(s)
        return root && (root.matches('input, textarea') ? root : root.querySelector('input:not([type=checkbox]):not([type=radio]), textarea'))
      })()
      if (input) { input.focus(); return true }
      return false
    }, { s: sel, f: fieldSel || null })
    ok(field || before.focused, `${name}: has a focused text field`, { field, before })
    await shrinkKeyboard(420)
    const after = await state(sel)
    ok(after.open, `${name}: stays open when the keyboard shrinks the viewport`, after)
    ok(after.focused, `${name}: text field stays focused`, after)
    ok(after.inView, `${name}: stays inside the visible viewport`, after)
    ok(after.height > 24, `${name}: remains usable (not collapsed)`, after)
  }

  await keepOpen('emoji picker', '.menu.epick', async () => {
    await page.click('.page-icon')
    await page.waitForSelector('.menu.epick input')
  })

  await keepOpen('view settings property search', '.dbpop', async () => {
    await page.click('.db-more')
    await page.click('.dbpop [data-setting="visibility"]')
    await page.waitForSelector('.dbpop .lay-q')
  })

  await keepOpen('database filter', '.dbpop', async () => {
    await page.click('.db-filter')
    await page.waitForSelector('.dbpop')
    const has = await page.$('.dbpop input, .dbpop textarea, .dbpop select')
    if (!has) {
      const add = await page.$('.dbpop .pb, .dbpop button')
      if (add) await add.click()
    }
    await sleep(80)
  })

  await keepOpen('date popover field', '.dbpop', async () => {
    await page.click('.db-tr[data-row="p-help-r1"] .db-td[data-prop="c-help-date"]')
    await page.waitForSelector('.dbpop .dq')
  })

  await keepOpen('inline math editor', '.texpop', async () => {
    await page.evaluate(() => { location.hash = '#p/p-demo' })
    await sleep(250)
    await page.click('.imath')
    await page.waitForSelector('.texpop textarea')
  })

  await keepOpen('block command filter', '.menu', async () => {
    await page.evaluate(() => { location.hash = '#p/p-demo' })
    await sleep(200)
    await page.click('.blk[data-type="p"]')
    await page.keyboard.press('Control+/')
    await page.waitForSelector('.menu-filter')
  }, '.menu-filter')

  // visualViewport-only shrink (iOS-style: layout viewport stays tall)
  await restore()
  await closeAll()
  await page.evaluate(() => { location.hash = '#p/p-help-tasks' })
  await sleep(250)
  await page.click('.page-icon')
  await page.waitForSelector('.menu.epick input')
  await page.focus('.menu.epick input')
  const mocked = await page.evaluate(() => {
    const vv = window.visualViewport
    if (!vv) return { ok: false, reason: 'no visualViewport' }
    const proto = Object.getPrototypeOf(vv)
    const orig = { height: vv.height, width: vv.width, offsetTop: vv.offsetTop, offsetLeft: vv.offsetLeft }
    try {
      Object.defineProperty(vv, 'height', { configurable: true, get: () => 400 })
      Object.defineProperty(vv, 'offsetTop', { configurable: true, get: () => 40 })
    } catch (e) {
      return { ok: false, reason: String(e), proto: !!proto }
    }
    vv.dispatchEvent(new Event('resize'))
    vv.dispatchEvent(new Event('scroll'))
    window.dispatchEvent(new Event('resize'))
    return { ok: true, orig, height: vv.height, offsetTop: vv.offsetTop }
  })
  await sleep(80)
  if (mocked.ok) {
    const after = await state('.menu.epick')
    ok(after.open && after.focused, 'emoji picker: stays open on visualViewport-only shrink', after)
    ok(after.inView, 'emoji picker: clamped to mocked visualViewport (offsetTop + height)', after)
  } else {
    ok(true, 'emoji picker: visualViewport mock skipped (' + mocked.reason + ')')
  }

  // Menus without a focused text field still close on a real window resize (desktop layout change).
  await restore()
  await closeAll()
  await page.click('button[title="더 보기"], button[title="More"]')
  await sleep(80)
  const moreOpen = await page.evaluate(() => !!document.querySelector('body > .menu'))
  await page.setViewportSize({ width: 400, height: 800 })
  await sleep(80)
  const moreClosed = await page.evaluate(() => !document.querySelector('body > .menu'))
  ok(moreOpen && moreClosed, 'plain menu without a text field still closes on window resize', { moreOpen, moreClosed })

  ok(!errs.length, 'no page errors', errs)
  await browser.close()
  process.exit(H.fails() ? 1 : 0)
})().catch((e) => { console.log('FAIL exception: ' + (e && e.stack || e)); process.exit(1) })
