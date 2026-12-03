import type { Locator, Page } from '@playwright/test'
import { test, expect } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await page.waitForFunction(() => window.api)
})
const roundTrip = async (page: Page): Promise<Locator> => {
  await page.evaluate(async () => {
    const client = window.api.createClient('/dist/sessionReplayWorkerMain.js')
    const id = await client.invoke('start', { local: true, upload: false })
    await client.invoke('record', 'frame', window.api.capture(document))
    window.session = await client.invoke('export')
    window.localId = id
    await client.invoke('stop')
    client.dispose()
    await window.api.mountPlayer(document.body, { source: { localId: id }, workerUrl: '/dist/sessionReplayWorkerMain.js' })
  })
  return page.locator('.SessionReplaySurface')
}

test('replays the assembled explorer and editor DOM using only the replay worker', async ({ page }) => {
  const workers: string[] = []
  page.on('worker', (worker) => {
    workers.push(worker.url())
  })
  const replay = await roundTrip(page)
  const explorer2 = replay.locator('.Explorer')
  await expect(explorer2).toContainText('hello.js')
  const editor2 = replay.locator('.Editor')
  await expect(editor2).toContainText('const answer = 42')
  expect(workers.every((url) => url.endsWith('/dist/sessionReplayWorkerMain.js'))).toBe(true)
})

test('shows the terminal message when a recorded terminal pane is open', async ({ page }) => {
  await page.evaluate(async () => {
    const commands = [
      ['Viewlet.createFunctionalRoot', 'Terminals', 1, true],
      ['Viewlet.setDom2', 1, [{ className: 'Terminals', type: 4 }]],
      ['Viewlet.appendToBody', 1],
      ['Viewlet.create', 'Terminal2', 2],
      ['Viewlet.setBounds', 2, 0, 0, 400, 160],
      ['Viewlet.append', 1, 2],
      ['Viewlet.dispose', 2],
    ]
    await window.api.mountPlayer(document.body, {
      source: {
        session: {
          events: [
            {
              data: { commandReplay: true, dom: { children: [], tag: 'body' }, styles: [], viewport: [800, 600] },
              sequence: 0,
              timestamp: 0,
              type: 'frame',
            },
            ...commands.map(([method, ...params], index) => ({
              data: { connection: 1, direction: 'to-renderer', message: { method, params }, renderer: true },
              sequence: index + 1,
              timestamp: [0, 0, 0, 1000, 1000, 1000, 2000][index],
              type: 'message',
            })),
          ],
          version: 1,
        },
      },
      workerUrl: '/dist/sessionReplayWorkerMain.js',
    })
  })
  const panel = page.locator('.SessionReplaySurface .Terminals')
  const message = panel.getByText("Terminal data can't be replayed", { exact: true })
  const slider = page.getByRole('slider', { name: 'Session replay position' })
  await expect(panel).toBeAttached()
  await expect(message).toHaveCount(0)
  await slider.evaluate((input: HTMLInputElement) => {
    input.value = '1000'
    input.dispatchEvent(new Event('input'))
  })
  await expect(message).toBeVisible()
  const xtermTerminal = panel.locator('.XtermTerminal')
  await expect(xtermTerminal).toHaveCSS('height', '160px')
  await slider.press('End')
  await expect(message).toHaveCount(0)
})

test('playback and seeking continue through virtual DOM updates with missing children', async ({ page }) => {
  await page.evaluate(async () => {
    const messages = [
      { method: 'Viewlet.createFunctionalRoot', params: ['Editor', 1, true] },
      {
        method: 'Viewlet.setDom2',
        params: [
          1,
          [
            { childCount: 1, className: 'Editor', type: 4 },
            { text: 'before', type: 12 },
          ],
        ],
      },
      { method: 'Viewlet.appendToBody', params: [1] },
      {
        method: 'Viewlet.setTreePatches',
        params: [
          1,
          [
            {
              nodes: [
                { childCount: 2, className: 'Editor', type: 4 },
                { childCount: 1, type: 4 },
              ],
              type: 2,
            },
          ],
        ],
      },
      {
        method: 'Viewlet.setTreePatches',
        params: [
          1,
          [
            { index: 0, type: 7 },
            { nodes: [{ text: 'continued', type: 12 }], type: 6 },
          ],
        ],
      },
    ]
    await window.api.mountPlayer(document.body, {
      source: {
        session: {
          events: [
            {
              data: { commandReplay: true, dom: { children: [], tag: 'body' }, styles: [], viewport: [800, 600] },
              sequence: 0,
              timestamp: 0,
              type: 'frame',
            },
            ...messages.map((message, index) => ({
              data: { connection: 1, direction: 'to-renderer', message, renderer: true },
              sequence: index + 1,
              timestamp: index < 3 ? 0 : (index - 2) * 1000,
              type: 'message',
            })),
          ],
          version: 1,
        },
      },
      workerUrl: '/dist/sessionReplayWorkerMain.js',
    })
  })
  const editor = page.locator('.SessionReplaySurface .Editor')
  const controls = page.getByRole('group', { name: 'Session replay controls' })
  const slider = controls.getByRole('slider')
  const status = controls.locator('output')
  await expect(editor).toHaveText('before')
  await controls.getByRole('button', { exact: true, name: 'Play' }).click()
  await expect(editor).toHaveText('continued')
  await expect(slider).toHaveValue('2000')
  await expect(status).not.toContainText('Incomplete replay virtual DOM')
  await slider.focus()
  await page.keyboard.press('Home')
  await expect(editor).toHaveText('before')
  await page.keyboard.press('End')
  await expect(editor).toHaveText('continued')
  await expect(status).not.toContainText('Incomplete replay virtual DOM')
})

test('starts at the first complete editor paint and returns to it when seeking or restarting', async ({ page }) => {
  await page.evaluate(async () => {
    const commands = [
      ['Css.addCssStyleSheet', 1, '.Workbench{background:rgb(32,55,71);width:800px;height:600px}'],
      ['Viewlet.createFunctionalRoot', 'Layout', 1, true],
      [
        'Viewlet.setDom2',
        1,
        [
          { childCount: 2, className: 'Workbench', id: 'Workbench', type: 4 },
          { childCount: 1, className: 'Explorer', type: 4 },
          { text: 'hello.js', type: 12 },
          { childCount: 1, className: 'Editor', type: 4 },
          { text: 'first complete editor paint', type: 12 },
        ],
      ],
      ['Viewlet.executeCommands', [['Viewlet.appendToBody', 1]]],
      ['Viewlet.setProperty', 1, '.Editor', 'textContent', 'edited'],
    ]
    await window.api.mountPlayer(document.body, {
      source: {
        session: {
          events: [
            {
              data: { commandReplay: true, dom: { children: [], tag: 'body' }, styles: [], viewport: [800, 600] },
              sequence: 0,
              timestamp: 0,
              type: 'frame',
            },
            ...commands.map(([method, ...params], index) => ({
              data: { connection: 1, direction: 'to-renderer', message: { method, params }, renderer: true },
              sequence: index + 1,
              timestamp: [100, 200, 300, 1000, 1500][index],
              type: 'message',
            })),
          ],
          version: 1,
        },
      },
      workerUrl: '/dist/sessionReplayWorkerMain.js',
    })
  })
  const surface = page.locator('.SessionReplaySurface')
  const editor3 = surface.locator('.Editor')
  await expect(editor3).toHaveText('first complete editor paint')
  const explorer3 = surface.locator('.Explorer')
  await expect(explorer3).toHaveText('hello.js')
  const workbench = surface.locator('#Workbench')
  await expect(workbench).toHaveCSS('background-color', 'rgb(32, 55, 71)')
  const targetLocator = page.locator('output')
  await expect(targetLocator).toHaveText('0.0 / 0.5 s')
  const slider = page.getByRole('slider')
  await slider.focus()
  await page.keyboard.press('End')
  const editor4 = surface.locator('.Editor')
  await expect(editor4).toHaveText('edited')
  await page.keyboard.press('Home')
  const editor5 = surface.locator('.Editor')
  await expect(editor5).toHaveText('first complete editor paint')
  await page.keyboard.press('End')
  await expect(slider).toHaveValue('500')
  await page.clock.install({ time: 0 })
  await page.clock.pauseAt(1000)
  await page.getByRole('button', { exact: true, name: 'Play' }).click()
  await expect(slider).toHaveValue('0')
  const editor6 = surface.locator('.Editor')
  await expect(editor6).toHaveText('first complete editor paint')
  await page.clock.resume()
  const editor7 = surface.locator('.Editor')
  await expect(editor7).toHaveText('edited')
  await expect(page.getByRole('button', { exact: true, name: 'Play' })).toBeVisible()
})

const timeline = async (page: Page, duration = 1500): Promise<void> =>
  page.evaluate(async (duration) => {
    const before = window.api.capture(document)
    document.querySelector('.Editor')!.textContent = 'edited after typing'
    document.querySelector('.Explorer')!.remove()
    const after = window.api.capture(document)
    await window.api.mountPlayer(document.body, {
      source: {
        session: {
          events: [
            { data: before, sequence: 0, timestamp: 0, type: 'frame' },
            { data: after, sequence: 1, timestamp: 1000, type: 'frame' },
            { data: {}, sequence: 2, timestamp: duration, type: 'message' },
          ],
          version: 1,
        },
      },
      workerUrl: '/dist/sessionReplayWorkerMain.js',
    })
  }, duration)

test('local recordings survive page reload', async ({ page }) => {
  await roundTrip(page)
  const id = await page.evaluate(() => window.localId)
  await page.reload()
  await page.waitForFunction(() => window.api)
  await page.evaluate(
    async (localId) => window.api.mountPlayer(document.body, { source: { localId }, workerUrl: '/dist/sessionReplayWorkerMain.js' }),
    id,
  )
  const editor8 = page.locator('.SessionReplaySurface').locator('.Editor')
  await expect(editor8).toContainText('const answer')
})

test('replay icon button supports keyboard play, pause and seeking', async ({ page }) => {
  await timeline(page)
  await page.clock.install({ time: 0 })
  await page.clock.pauseAt(1000)
  const controls = page.getByRole('group', { name: 'Session replay controls' })
  const play = controls.getByRole('button', { exact: true, name: 'Play' })
  const targetLocator2 = play.locator('svg')
  await expect(targetLocator2).toHaveAttribute('aria-hidden', 'true')
  const playIcon = await play.locator('path').getAttribute('d')
  await play.focus()
  await page.keyboard.press('Space')
  const pause = controls.getByRole('button', { exact: true, name: 'Pause' })
  await expect(pause).toBeFocused()
  const targetLocator3 = pause.locator('path')
  await expect(targetLocator3).not.toHaveAttribute('d', playIcon!)
  await page.keyboard.press('Space')
  await expect(play).toBeFocused()
  const targetLocator4 = play.locator('path')
  await expect(targetLocator4).toHaveAttribute('d', playIcon!)
  await page.keyboard.press('Tab')
  const slider = controls.getByRole('slider')
  await expect(slider).toBeFocused()
  await page.keyboard.press('End')
  await expect(slider).toHaveValue('1500')
  await expect(slider).toHaveJSProperty('ariaValueText', '1.5 / 1.5 s')
  await expect(slider).toHaveCSS('--replay-progress', '100%')
  await page.keyboard.press('Home')
  await expect(slider).toHaveValue('0')
  await expect(slider).toHaveCSS('--replay-progress', '0%')
})

test('replay shortcuts toggle playback and seek in five-second steps', async ({ page }) => {
  await timeline(page, 12_000)
  await page.clock.install({ time: 0 })
  await page.clock.pauseAt(1000)
  const play = page.getByRole('button', { exact: true, name: 'Play' })
  const pause = page.getByRole('button', { exact: true, name: 'Pause' })
  const slider = page.getByRole('slider')

  await page.keyboard.press('Space')
  await expect(pause).toBeVisible()
  await page.keyboard.press('Space')
  await expect(play).toBeVisible()

  await page.keyboard.press('ArrowRight')
  await expect(slider).toHaveValue('5000')
  await slider.focus()
  await page.keyboard.press('ArrowRight')
  await expect(slider).toHaveValue('10000')
  await page.keyboard.press('ArrowRight')
  await expect(slider).toHaveValue('12000')
  await page.keyboard.press('ArrowLeft')
  await expect(slider).toHaveValue('7000')
  await page.keyboard.press('ArrowLeft')
  await expect(slider).toHaveValue('2000')
  await page.keyboard.press('ArrowLeft')
  await expect(slider).toHaveValue('0')
  await expect(slider).toBeFocused()

  const previews = page.getByRole('checkbox', { name: 'Timeline previews' })
  await previews.focus()
  await page.keyboard.press('Space')
  await expect(previews).not.toBeChecked()
  await expect(play).toBeVisible()
})

test('replay controls fit a narrow viewport with usable pointer targets', async ({ page }) => {
  await page.setViewportSize({ height: 640, width: 320 })
  await timeline(page)
  const controls = page.getByRole('group', { name: 'Session replay controls' })
  const button = await controls.getByRole('button').boundingBox()
  const slider = await controls.getByRole('slider').boundingBox()
  const status = await controls.locator('output').boundingBox()
  expect(button!.width).toBeGreaterThanOrEqual(44)
  expect(button!.height).toBeGreaterThanOrEqual(44)
  expect(slider!.height).toBeGreaterThanOrEqual(24)
  expect(slider!.width).toBeGreaterThan(50)
  expect(button!.x + button!.width).toBeLessThan(slider!.x)
  expect(slider!.x + slider!.width).toBeLessThan(status!.x)
  expect(status!.x + status!.width).toBeLessThanOrEqual(320)
})

test('worker captures the recording browser metadata in local storage and export', async ({ page }) => {
  await roundTrip(page)
  const result = await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lvce-session-replays', 1)
      request.onsuccess = (): void => resolve(request.result)
      request.onerror = (): void => reject(request.error || new Error('Could not read local session metadata'))
    })
    const stored = await new Promise((resolve, reject) => {
      const request = database.transaction('sessions').objectStore('sessions').get(window.localId)
      request.onsuccess = (): void => resolve(request.result)
      request.onerror = (): void => reject(request.error || new Error('Could not read local session metadata'))
    })
    database.close()
    return { expected: { platform: navigator.platform, userAgent: navigator.userAgent }, exported: window.session, stored }
  })
  expect(result.expected.userAgent).toContain('Chrome/')
  expect(result.exported).toMatchObject(result.expected)
  expect(result.stored).toMatchObject(result.expected)
})

test('activity chart shows quiet gaps and peaks, and clicking it keeps playback running', async ({ page }) => {
  await page.evaluate(async () => {
    const before = window.api.capture(document)
    document.querySelector('.Editor')!.textContent = 'activity near the end'
    const after = window.api.capture(document)
    await window.api.mountPlayer(document.body, {
      source: {
        session: {
          events: [
            { data: before, sequence: 0, timestamp: 0, type: 'frame' },
            { data: {}, sequence: 1, timestamp: 2000, type: 'message' },
            { data: {}, sequence: 2, timestamp: 2100, type: 'message' },
            { data: after, sequence: 3, timestamp: 8000, type: 'frame' },
            { data: {}, sequence: 4, timestamp: 8050, type: 'message' },
            { data: {}, sequence: 5, timestamp: 8100, type: 'message' },
            { data: {}, sequence: 6, timestamp: 10_000, type: 'message' },
          ],
          version: 1,
        },
      },
      workerUrl: '/dist/sessionReplayWorkerMain.js',
    })
  })
  const chart = page.getByRole('img', { name: 'Session replay activity' })
  await expect(chart).toBeVisible()
  const fills = await chart.locator('path').evaluate((node) => {
    const path = node as SVGPathElement
    return [
      path.isPointInFill(new DOMPoint(1, 47)),
      path.isPointInFill(new DOMPoint(120, 47)),
      path.isPointInFill(new DOMPoint(49, 47)),
      path.isPointInFill(new DOMPoint(49, 10)),
      path.isPointInFill(new DOMPoint(193, 10)),
    ]
  })
  expect(fills).toEqual([false, false, true, false, true])
  const bounds = (await chart.boundingBox())!
  const slider = page.getByRole('slider')
  const sliderBounds = (await slider.boundingBox())!
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(sliderBounds.y)
  expect(bounds.x).toBeCloseTo(sliderBounds.x + 6.5)
  expect(bounds.width).toBeCloseTo(sliderBounds.width - 13)
  await page.clock.install({ time: 0 })
  await page.clock.pauseAt(1000)
  await page.getByRole('button', { exact: true, name: 'Play' }).click()
  await expect(page.getByRole('button', { exact: true, name: 'Pause' })).toBeVisible()
  await chart.click({ position: { x: bounds.width * 0.82, y: 24 } })
  await expect(page.getByRole('button', { exact: true, name: 'Pause' })).toBeVisible()
  const editor9 = page.locator('.SessionReplaySurface').locator('.Editor')
  await expect(editor9).toHaveText('activity near the end')
  expect(Number(await slider.inputValue())).toBeGreaterThanOrEqual(8100)
  expect(Number(await slider.inputValue())).toBeLessThan(8300)
  await expect(slider).toBeFocused()
  await page.getByRole('button', { exact: true, name: 'Pause' }).click()
  await slider.focus()
  await page.keyboard.press('Home')
  await expect(slider).toHaveValue('0')
  const targetLocator5 = chart.locator('line')
  await expect(targetLocator5).toHaveAttribute('x1', '0')
  await page.keyboard.press('End')
  await expect(slider).toHaveValue('10000')
  const targetLocator6 = chart.locator('line')
  await expect(targetLocator6).toHaveAttribute('x1', '240')
})

test('a zero-duration replay has a flat activity chart and can be clicked safely', async ({ page }) => {
  await page.evaluate(async () => {
    const frame = window.api.capture(document)
    await window.api.mountPlayer(document.body, {
      source: { session: { events: [{ data: frame, sequence: 0, timestamp: 0, type: 'frame' }], version: 1 } },
      workerUrl: '/dist/sessionReplayWorkerMain.js',
    })
  })
  const chart = page.getByRole('img', { name: 'Session replay activity' })
  const targetLocator7 = chart.locator('path')
  await expect(targetLocator7).toHaveAttribute('d', '')
  await chart.click()
  await expect(page.getByRole('slider')).toHaveValue('0')
  const targetLocator8 = page.locator('output')
  await expect(targetLocator8).toHaveText('0.0 / 0.0 s')
})

test('timeline hover previews seek independently and leave the playing frame untouched', async ({ page }) => {
  await timeline(page)
  const slider = page.getByRole('slider')
  const bounds = (await slider.boundingBox())!
  await slider.hover({ position: { x: bounds.width - 7, y: 14 } })
  const popup = page.locator('.SessionReplayPreview')
  const preview = page.frameLocator('iframe[title="Session replay preview"]')
  await expect(popup).toBeVisible()
  const editor10 = preview.locator('.Editor')
  await expect(editor10).toHaveText('edited after typing')
  const explorer4 = preview.locator('.Explorer')
  await expect(explorer4).toHaveCount(0)
  const editor11 = page.locator('.SessionReplaySurface .Editor')
  await expect(editor11).toContainText('const answer = 42')
  await expect(slider).toHaveValue('0')
  await slider.hover({ position: { x: 7, y: 14 } })
  const editor12 = preview.locator('.Editor')
  await expect(editor12).toContainText('const answer = 42')
  const explorer5 = preview.locator('.Explorer')
  await expect(explorer5).toContainText('hello.js')
  await page.clock.install({ time: 0 })
  await page.clock.pauseAt(1000)
  await page.getByRole('button', { exact: true, name: 'Play' }).click()
  await slider.hover({ position: { x: bounds.width - 7, y: 14 } })
  await page.clock.runFor(100)
  const editor13 = preview.locator('.Editor')
  await expect(editor13).toHaveText('edited after typing')
  await expect(page.getByRole('button', { exact: true, name: 'Pause' })).toBeVisible()
  expect(Number(await slider.inputValue())).toBeLessThan(1000)
  await page.mouse.move(0, 0)
  await expect(popup).toBeHidden()
})

test('preview styles, root themes and media queries are isolated from playback', async ({ page }) => {
  await page.evaluate(async () => {
    const before = window.api.capture(document)
    before.documentElement = { className: 'before', style: '--editor-color: rgb(0, 128, 0)' }
    before.styles = ['.Editor { color: var(--editor-color) }']
    const after = structuredClone(before)
    after.documentElement = { className: 'after', style: '--editor-color: rgb(255, 0, 0)' }
    after.viewport = [800, 600]
    after.styles = ['.Editor { color: var(--editor-color) } @media (width: 800px) { .Editor { background: rgb(0, 0, 255) } }']
    await window.api.mountPlayer(document.body, {
      source: {
        session: {
          events: [
            { data: before, sequence: 0, timestamp: 0, type: 'frame' },
            { data: after, sequence: 1, timestamp: 1000, type: 'frame' },
          ],
          version: 1,
        },
      },
      workerUrl: '/dist/sessionReplayWorkerMain.js',
    })
  })
  const chart = page.getByRole('img', { name: 'Session replay activity' })
  const bounds = (await chart.boundingBox())!
  await chart.dispatchEvent('pointermove', { clientX: bounds.x + bounds.width, pointerType: 'mouse' })
  const preview = page.frameLocator('iframe[title="Session replay preview"]')
  const editor14 = preview.locator('.Editor')
  await expect(editor14).toHaveCSS('color', 'rgb(255, 0, 0)')
  const editor15 = preview.locator('.Editor')
  await expect(editor15).toHaveCSS('background-color', 'rgb(0, 0, 255)')
  const targetLocator9 = preview.locator('html')
  await expect(targetLocator9).toHaveClass('after')
  const targetLocator10 = page.locator('html')
  await expect(targetLocator10).toHaveClass('before')
  const editor16 = page.locator('.SessionReplaySurface .Editor')
  await expect(editor16).toHaveCSS('color', 'rgb(0, 128, 0)')
})

test('preview setting persists and disables preview requests and rendering', async ({ page }) => {
  await timeline(page)
  const setting = page.getByRole('checkbox', { name: 'Timeline previews' })
  await expect(setting).toBeChecked()
  await page.getByRole('slider').hover()
  const sessionReplayPreview = page.locator('.SessionReplayPreview')
  await expect(sessionReplayPreview).toBeVisible()
  await setting.uncheck()
  await page.getByRole('slider').hover()
  const sessionReplayPreview2 = page.locator('.SessionReplayPreview')
  await expect(sessionReplayPreview2).toBeHidden()
  const targetLocator11 = page.locator('iframe')
  await expect(targetLocator11).toHaveCount(0)
  await page.reload()
  await page.waitForFunction(() => window.api)
  await timeline(page)
  await expect(setting).not.toBeChecked()
  await page.getByRole('slider').hover()
  const targetLocator12 = page.locator('iframe')
  await expect(targetLocator12).toHaveCount(0)
  await setting.check()
  await page.getByRole('slider').hover()
  const sessionReplayPreview3 = page.locator('.SessionReplayPreview')
  await expect(sessionReplayPreview3).toBeVisible()
})

test('preview stays within a narrow viewport and dismisses on Escape', async ({ page }) => {
  await page.setViewportSize({ height: 640, width: 320 })
  await timeline(page)
  const chart = page.getByRole('img', { name: 'Session replay activity' })
  await chart.hover()
  const popup = page.locator('.SessionReplayPreview')
  await expect(popup).toBeVisible()
  const bounds = (await popup.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320)
  expect(bounds.y).toBeGreaterThanOrEqual(0)
  expect(bounds.y + bounds.height).toBeLessThan((await chart.boundingBox())!.y)
  await page.keyboard.press('Escape')
  await expect(popup).toBeHidden()
})

test('leaving the timeline discards delayed previews and disabling stops further requests', async ({ page }) => {
  await page.evaluate(() => {
    // Preserve the native receiver while simulating a slow worker under the fake clock.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: { method: string; params?: [number, { type: string }] }): void {
      if (message.method === 'SessionReplay.dispatch' && message.params?.[1].type === 'preview') {
        document.documentElement.dataset.previewRequests = String(Number(document.documentElement.dataset.previewRequests || 0) + 1)
        // eslint-disable-next-line e2e/no-timeouts, unicorn/no-this-outside-of-class
        setTimeout(() => original.call(this, message), 500)
        // eslint-disable-next-line unicorn/no-this-outside-of-class
      } else original.call(this, message)
    }
  })
  await timeline(page)
  await page.clock.install()
  await page.getByRole('slider').hover()
  await page.clock.runFor(100)
  const targetLocator13 = page.locator('html')
  await expect(targetLocator13).toHaveAttribute('data-preview-requests', '1')
  await page.mouse.move(0, 0)
  await page.clock.runFor(1000)
  const sessionReplayPreview4 = page.locator('.SessionReplayPreview')
  await expect(sessionReplayPreview4).toBeHidden()
  const targetLocator14 = page.locator('iframe')
  await expect(targetLocator14).toHaveCount(0)
  await page.getByRole('checkbox', { name: 'Timeline previews' }).uncheck()
  await page.getByRole('slider').hover()
  await page.clock.runFor(1000)
  const targetLocator15 = page.locator('html')
  await expect(targetLocator15).toHaveAttribute('data-preview-requests', '1')
  const targetLocator16 = page.locator('iframe')
  await expect(targetLocator16).toHaveCount(0)
})

test('an explicit preview option overrides the saved setting and player disposal removes the preview', async ({ page }) => {
  await page.evaluate(async () => {
    localStorage.setItem('sessionReplay.timelinePreviewEnabled', 'true')
    const frame = window.api.capture(document)
    window.stopObserving = await window.api.mountPlayer(document.body, {
      source: { session: { events: [{ data: frame, sequence: 0, timestamp: 0, type: 'frame' }], version: 1 } },
      timelinePreviewEnabled: false,
      workerUrl: '/dist/sessionReplayWorkerMain.js',
    })
  })
  const setting = page.getByRole('checkbox', { name: 'Timeline previews' })
  await expect(setting).not.toBeChecked()
  await setting.check()
  await page.getByRole('slider').hover()
  const sessionReplayPreview5 = page.locator('.SessionReplayPreview')
  await expect(sessionReplayPreview5).toBeVisible()
  const sessionReplayPreviewTime = page.locator('.SessionReplayPreviewTime')
  await expect(sessionReplayPreviewTime).toHaveText('0.0 s')
  await page.evaluate(() => window.stopObserving())
  const sessionReplayPreview6 = page.locator('.SessionReplayPreview')
  await expect(sessionReplayPreview6).toHaveCount(0)
  const targetLocator17 = page.locator('iframe')
  await expect(targetLocator17).toHaveCount(0)
})

test('dragging the activity timeline updates the preview and progress before release and captures the pointer outside the chart', async ({
  page,
}) => {
  await timeline(page)
  const chart = page.getByRole('img', { name: 'Session replay activity' })
  const bounds = (await chart.boundingBox())!
  const slider = page.getByRole('slider')
  const preview = page.frameLocator('iframe[title="Session replay preview"]')
  const cursor = chart.locator('line')
  await page.mouse.move(bounds.x + bounds.width * 0.25, bounds.y + bounds.height / 2)
  await page.mouse.down()
  for (const fraction of [0.75, 0.25]) {
    await page.mouse.move(bounds.x + bounds.width * fraction, bounds.y + bounds.height / 2, { steps: 5 })
    const text = fraction > 0.5 ? 'edited after typing' : 'const answer'
    const editor17 = page.locator('.SessionReplaySurface .Editor')
    await expect(editor17).toContainText(text)
    const editor18 = preview.locator('.Editor')
    await expect(editor18).toContainText(text)
    await expect(slider).toHaveValue(String(1500 * fraction))
    await expect(slider).toHaveCSS('--replay-progress', `${fraction * 100}%`)
    await expect(cursor).toHaveAttribute('x1', String(fraction * 240))
  }
  await page.mouse.move(bounds.x + bounds.width + 20, bounds.y - 20)
  await expect(slider).toHaveValue('1500')
  await expect(slider).toHaveCSS('--replay-progress', '100%')
  await page.mouse.move(bounds.x - 20, bounds.y - 20)
  await expect(slider).toHaveValue('0')
  await expect(slider).toHaveCSS('--replay-progress', '0%')
  await page.mouse.up()
  await chart.hover({ position: { x: bounds.width * 0.75, y: bounds.height / 2 } })
  const editor19 = preview.locator('.Editor')
  await expect(editor19).toHaveText('edited after typing')
  await expect(slider).toHaveValue('0')
})

test('cancelling an activity timeline drag stops seeking', async ({ page }) => {
  await timeline(page)
  const chart = page.getByRole('img', { name: 'Session replay activity' })
  const bounds = (await chart.boundingBox())!
  await page.mouse.move(bounds.x + bounds.width * 0.25, bounds.y + bounds.height / 2)
  await page.mouse.down()
  await expect(page.getByRole('slider')).toHaveValue('375')
  await chart.dispatchEvent('pointercancel', { pointerId: 1 })
  await page.mouse.move(bounds.x + bounds.width * 0.75, bounds.y + bounds.height / 2)
  const editor20 = page.frameLocator('iframe[title="Session replay preview"]').locator('.Editor')
  await expect(editor20).toHaveText('edited after typing')
  await expect(page.getByRole('slider')).toHaveValue('375')
  await page.mouse.up()
})

test('changes playback speed without jumping and keeps the selected speed after seeking', async ({ page }) => {
  await timeline(page)
  await page.clock.install({ time: 0 })
  await page.clock.pauseAt(1000)
  const speed = page.getByRole('combobox', { name: 'Playback speed' })
  const slider = page.getByRole('slider')
  const play = page.getByRole('button', { exact: true, name: 'Play' })
  const pause = page.getByRole('button', { exact: true, name: 'Pause' })

  await expect(speed).toHaveValue('1')
  await speed.selectOption('2')
  await expect(slider).toHaveValue('0')
  await play.click()
  await expect(pause).toBeVisible()
  await page.clock.runFor(50)
  await expect(slider).toHaveValue('100')

  await speed.selectOption('0.5')
  await expect(slider).toHaveValue('100')
  await page.clock.runFor(50)
  await expect(slider).toHaveValue('125')

  await pause.click()
  await expect(play).toBeVisible()
  await slider.press('Home')
  await expect(slider).toHaveValue('0')
  await expect(speed).toHaveValue('0.5')
  await play.click()
  await expect(pause).toBeVisible()
  await page.clock.runFor(50)
  await expect(slider).toHaveValue('25')
})

for (const playing of [false, true]) {
  const buttonName = playing ? 'Pause' : 'Play'
  const advance = playing ? 50 : 0
  for (const control of ['slider click', 'slider drag', 'activity chart', 'activity drag']) {
    test(`${control} preserves ${playing ? 'playing' : 'paused'} playback when seeking forward and backward`, async ({ page }) => {
      await timeline(page)
      await page.clock.install({ time: 0 })
      await page.clock.pauseAt(1000)
      const slider = page.getByRole('slider')
      if (playing) await page.getByRole('button', { exact: true, name: 'Play' }).click()
      const target = control.startsWith('activity') ? page.getByRole('img', { name: 'Session replay activity' }) : slider
      const bounds = (await target.boundingBox())!
      if (control.endsWith('drag')) {
        await page.mouse.move(bounds.x + 7, bounds.y + bounds.height / 2)
        await page.mouse.down()
      }
      for (const fraction of [0.75, 0.25]) {
        if (control.endsWith('drag')) {
          await page.mouse.move(bounds.x + bounds.width * fraction, bounds.y + bounds.height / 2, { steps: 5 })
        } else {
          await target.click({ position: { x: bounds.width * fraction, y: bounds.height / 2 } })
        }
        const editor21 = page.locator('.SessionReplaySurface .Editor')
        await expect(editor21).toContainText(fraction > 0.5 ? 'edited after typing' : 'const answer')
        await expect(page.getByRole('button', { exact: true, name: buttonName })).toBeVisible()
        const position = Number(await slider.inputValue())
        expect(position).toBeGreaterThan(1500 * fraction - 30)
        expect(position).toBeLessThan(1500 * fraction + 30)
        await page.clock.runFor(50)
        await expect(slider).toHaveValue(String(position + advance))
      }
      if (control.endsWith('drag')) await page.mouse.up()
      const position = Number(await slider.inputValue())
      await page.clock.runFor(50)
      await expect(slider).toHaveValue(String(position + advance))
      await expect(page.getByRole('button', { exact: true, name: buttonName })).toBeVisible()
    })
  }
}

test('player receives its controls and sanitized replay frame as virtual DOM from the worker', async ({ page }) => {
  await page.evaluate(() => {
    const NativeWorker = Worker
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.addEventListener('message', ({ data }) => {
          if (data.result?.dom?.attrs?.class !== 'SessionReplay') {
            return
          }

          document.documentElement.dataset.workerView = 'true'
          if (data.result.frame) document.documentElement.dataset.workerFrame = 'true'
        })
      }
    }
  })
  await timeline(page)
  const targetLocator18 = page.locator('html')
  await expect(targetLocator18).toHaveAttribute('data-worker-view', 'true')
  const targetLocator19 = page.locator('html')
  await expect(targetLocator19).toHaveAttribute('data-worker-frame', 'true')
  await page.getByRole('slider').focus()
  await page.keyboard.press('End')
  const editor22 = page.locator('.SessionReplaySurface .Editor')
  await expect(editor22).toHaveText('edited after typing')
  await expect(page.getByRole('slider')).toBeFocused()
})

test('preview controls remain separate from recorded input controls', async ({ page }) => {
  await page.evaluate(() => {
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    document.querySelector('.Editor')!.append(checkbox)
  })
  await timeline(page)
  const sessionReplaySurface = page.locator('.SessionReplaySurface input[type="checkbox"]')
  await expect(sessionReplaySurface).toHaveCount(1)
  await page.getByRole('checkbox', { name: 'Timeline previews' }).uncheck()
  await page.getByRole('slider').hover()
  const sessionReplayPreview7 = page.locator('.SessionReplayPreview')
  await expect(sessionReplayPreview7).toBeHidden()
  const targetLocator20 = page.locator('iframe')
  await expect(targetLocator20).toHaveCount(0)
  const sessionReplaySurface2 = page.locator('.SessionReplaySurface input[type="checkbox"]')
  await expect(sessionReplaySurface2).not.toBeChecked()
  await page.getByRole('checkbox', { name: 'Timeline previews' }).check()
  await page.getByRole('slider').hover()
  const sessionReplayPreview8 = page.locator('.SessionReplayPreview')
  await expect(sessionReplayPreview8).toBeVisible()
})

test('keeps a resized command replay wide enough to show the right edge', async ({ page }) => {
  await page.setViewportSize({ height: 1000, width: 1680 })
  await page.evaluate(async () => {
    const commands = [
      ['Viewlet.createFunctionalRoot', 'Layout', 1, true],
      [
        'Viewlet.setDom2',
        1,
        [
          { childCount: 1, id: 'Workbench', type: 4 },
          { childCount: 0, id: 'right-edge', type: 4 },
        ],
      ],
      ['Viewlet.appendToBody', 1],
      [
        'Viewlet.setCss',
        1,
        '#Workbench { width: 100%; height: 100%; --TitleBarWidth: 800px; } #right-edge { position: absolute; left: calc(var(--TitleBarWidth) - 20px); width: 20px; height: 20px; background: red; }',
      ],
      [
        'Viewlet.setCss',
        1,
        '#Workbench { width: 100%; height: 100%; --TitleBarWidth: 1600px; } #right-edge { position: absolute; left: calc(var(--TitleBarWidth) - 20px); width: 20px; height: 20px; background: red; }',
      ],
    ]
    await window.api.mountPlayer(document.body, {
      source: {
        session: {
          events: [
            {
              data: { commandReplay: true, dom: { children: [], tag: 'body' }, styles: [], viewport: [800, 600] },
              sequence: 0,
              timestamp: 0,
              type: 'frame',
            },
            ...commands.map(([method, ...params], index) => ({
              data: { connection: 1, direction: 'to-renderer', message: { method, params }, renderer: true },
              sequence: index + 1,
              timestamp: index === 4 ? 1000 : 0,
              type: 'message',
            })),
          ],
          version: 1,
        },
      },
      workerUrl: '/dist/sessionReplayWorkerMain.js',
    })
  })
  const surface = page.locator('.SessionReplaySurface')
  const slider = page.getByRole('slider')
  await expect(surface).toHaveCSS('width', '800px')
  await slider.press('End')
  await expect(surface).toHaveCSS('width', '1600px')
  const rightEdge = surface.locator('#right-edge')
  await expect(rightEdge).toBeInViewport()
  await slider.press('Home')
  await expect(surface).toHaveCSS('width', '800px')
})

test('records real pointer moves and replays their coordinates when seeking', async ({ page }) => {
  await page.evaluate(async () => {
    const client = window.api.createClient('/dist/sessionReplayWorkerMain.js')
    await client.invoke('start', { local: false, upload: false })
    await client.invoke('record', 'frame', window.api.capture(document))
    let recorded = 0
    const stop = window.api.observePointer(
      document,
      async (position) => {
        await client.invoke('record', 'pointermove', position)
        recorded++
        document.body.dataset.recordedPointers = String(recorded)
        if (recorded !== 2) return
        stop()
        const session = await client.invoke('export')
        client.dispose()
        await window.api.mountPlayer(document.body, { source: { session }, workerUrl: '/dist/sessionReplayWorkerMain.js' })
      },
      (error) => {
        throw error
      },
    )
  })
  await page.mouse.move(123, 145)
  const targetLocator21 = page.locator('body')
  await expect(targetLocator21).toHaveAttribute('data-recorded-pointers', '1')
  await page.mouse.move(303, 305)
  const slider = page.getByRole('slider')
  await expect(slider).toBeEnabled()
  const cursor = page.locator('.SessionReplayCursor')
  await expect(cursor).toHaveCount(0)
  await slider.focus()
  await page.keyboard.press('End')
  await expect(cursor).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 303, 305)')
  await expect(cursor).toHaveCSS('pointer-events', 'none')
  await page.keyboard.press('Home')
  await expect(cursor).toHaveCount(0)
})
