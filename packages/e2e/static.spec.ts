import { test, expect } from '@playwright/test'

test('opens an exported recording from the GitHub Pages subdirectory', async ({ page }) => {
  const workers: string[] = []
  page.on('worker', (worker) => {
    workers.push(worker.url())
  })
  await page.goto('/session-replay-worker/replay/')
  await page.getByLabel('Open session recording').setInputFiles({
    buffer: Buffer.from(
      JSON.stringify({
        events: [
          {
            data: { dom: { children: [{ text: 'Recorded editor' }], tag: 'body' }, styles: [], viewport: [800, 600] },
            sequence: 0,
            timestamp: 0,
            type: 'frame',
          },
        ],
        version: 1,
      }),
    ),
    mimeType: 'application/json',
    name: 'session.json',
  })
  const sessionReplaySurface = page.locator('.SessionReplaySurface')
  await expect(sessionReplaySurface).toHaveText('Recorded editor')
  const targetLocator = page.locator('body')
  await expect(targetLocator).toHaveCount(1)
  const sessionReplaySurface2 = page.locator('.SessionReplaySurface body')
  await expect(sessionReplaySurface2).toHaveCount(0)
  expect(workers).toEqual(['http://127.0.0.1:4317/session-replay-worker/dist/sessionReplayWorkerMain.js'])
})

test('opens a pooled recording file with its stylesheet definitions', async ({ page }) => {
  await page.goto('/session-replay-worker/replay/')
  await page.getByLabel('Open session recording').setInputFiles({
    buffer: Buffer.from(
      JSON.stringify({
        events: [
          {
            data: {
              dom: { attrs: { class: 'Editor' }, children: [{ text: 'Recorded editor' }], tag: 'main' },
              styles: [0],
              viewport: [800, 600],
            },
            sequence: 0,
            styleDefinitions: ['.Editor { color: rgb(0, 128, 0) }'],
            timestamp: 0,
            type: 'frame',
          },
        ],
        version: 2,
      }),
    ),
    mimeType: 'application/json',
    name: 'pooled-session.json',
  })
  const editor = page.locator('.SessionReplaySurface .Editor')
  await expect(editor).toHaveText('Recorded editor')
  await expect(editor).toHaveCSS('color', 'rgb(0, 128, 0)')
})

test('reports malformed JSON and allows another file to be selected', async ({ page }) => {
  await page.goto('/session-replay-worker/replay/')
  await page.getByLabel('Open session recording').setInputFiles({
    buffer: Buffer.from('not json'),
    mimeType: 'application/json',
    name: 'invalid.json',
  })
  await expect(page.getByRole('alert')).toContainText('Cannot open recording:')
  await expect(page.getByLabel('Open session recording')).toBeEnabled()
  const targetLocator2 = page.locator('iframe')
  await expect(targetLocator2).toHaveCount(0)
})

test('exports a landing page linking the tests and manual player', async ({ page }) => {
  await page.goto('/session-replay-worker/')
  await page.getByRole('link', { name: 'End-to-end tests' }).click()
  await expect(page).toHaveURL(/\/session-replay-worker\/tests\/$/)
  await page.getByRole('link', { name: 'Manual replay' }).click()
  await expect(page.getByLabel('Open session recording')).toBeVisible()
})

test('runs the exported browser suite from the GitHub Pages subdirectory', async ({ page }) => {
  // The browser suite runs every scenario twice to verify repeatability.
  // eslint-disable-next-line e2e/no-timeouts
  test.setTimeout(90_000)
  const errors: string[] = []
  page.on('pageerror', (error) => {
    errors.push(error.message)
  })
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`)
  })
  await page.route('https://evil.invalid/**', (route) => {
    errors.push(`Unsafe replay request: ${route.request().url()}`)
    return route.abort()
  })
  await page.goto('/session-replay-worker/tests')
  await expect(page).toHaveURL(/\/session-replay-worker\/tests\/$/)
  await page.getByRole('button', { name: 'Run all tests' }).click()
  const summary2 = page.locator('#summary')
  await expect(summary2).not.toHaveAttribute('data-state', 'running', { timeout: 60_000 })
  const targetLocator3 = page.locator('li[data-state="failed"]')
  await expect(targetLocator3).toHaveText([])
  const targetLocator4 = page.locator('li[data-state="passed"]')
  await expect(targetLocator4).toHaveCount(21)
  expect(errors).toEqual([])
  await page.getByRole('button', { name: 'Run all tests' }).click()
  const summary3 = page.locator('#summary')
  await expect(summary3).not.toHaveAttribute('data-state', 'running', { timeout: 60_000 })
  const targetLocator5 = page.locator('li[data-state="failed"]')
  await expect(targetLocator5).toHaveText([])
  const stage2 = page.locator('#stage iframe')
  await expect(stage2).toHaveCount(0)
  expect(errors).toEqual([])
})

test('exports direct test links and reports unknown tests', async ({ page }) => {
  await page.goto('/session-replay-worker/tests/?test=replays%20CSS%20styles')
  const summary4 = page.locator('#summary')
  await expect(summary4).toHaveText('1 passed, 0 failed')
  await page.reload()
  const summary5 = page.locator('#summary')
  await expect(summary5).toHaveText('1 passed, 0 failed')
  await page.goto('/session-replay-worker/tests/?test=unknown')
  const summary6 = page.locator('#summary')
  await expect(summary6).toHaveText('Unknown test: unknown')
  await expect(page.getByRole('button', { name: 'Run all tests' })).toBeDisabled()
})

test('reports a failed browser scenario when the published worker cannot load', async ({ page }) => {
  await page.route('**/dist/sessionReplayWorkerMain.js', (route) => route.abort())
  await page.goto('/session-replay-worker/tests/?test=replays%20CSS%20styles')
  const summary7 = page.locator('#summary')
  await expect(summary7).toHaveText('0 passed, 1 failed')
  const targetLocator6 = page.locator('li[data-state="failed"]')
  await expect(targetLocator6).toContainText('Session replay worker failed to load')
  await expect(page.getByRole('button', { exact: true, name: 'Run test' })).toBeEnabled()
})
