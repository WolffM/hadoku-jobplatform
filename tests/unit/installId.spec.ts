import { test, expect } from '@playwright/test'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHeaders, keyHeaders, resetInstallHeaders } from '../../scripts/install-id.mjs'

/**
 * scripts/install-id.mjs, in Node (no page): the installation id a keyed script
 * sends beside X-User-Key, read from $XDG_CONFIG_HOME/hadoku/install-id.
 */

const ID = '0123456789abcdef0123456789abcdef'
let config = ''
const savedXdg = process.env.XDG_CONFIG_HOME

function machine(content: string | null): void {
  config = mkdtempSync(join(tmpdir(), 'install-id-'))
  process.env.XDG_CONFIG_HOME = config
  resetInstallHeaders()
  if (content === null) return
  mkdirSync(join(config, 'hadoku'))
  writeFileSync(join(config, 'hadoku', 'install-id'), content)
}

test.afterEach(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedXdg
  resetInstallHeaders()
  rmSync(config, { recursive: true, force: true })
})

test('reads the id once and sends it beside the key', () => {
  machine(`${ID}\n`)
  expect(installHeaders()).toEqual({ 'X-Hadoku-Install': ID })
  // Once per process: a later change to the file is not seen.
  writeFileSync(join(config, 'hadoku', 'install-id'), 'f'.repeat(32))
  expect(keyHeaders('k')).toEqual({ 'X-User-Key': 'k', 'X-Hadoku-Install': ID })
})

for (const [label, content] of [
  ['no file', null],
  ['an empty file', ''],
  ['not an id', 'not-an-id'],
  ['uppercase hex', ID.toUpperCase()],
  ['31 characters', ID.slice(0, 31)]
] as const) {
  test(`sends nothing extra with ${label}`, () => {
    machine(content)
    expect(installHeaders()).toEqual({})
    expect(keyHeaders('k')).toEqual({ 'X-User-Key': 'k' })
    // The id is dev-vault's to create, never this helper's.
    if (content === null) expect(existsSync(join(config, 'hadoku'))).toBe(false)
  })
}

test('a real request carries both headers', async () => {
  machine(ID)
  let seen: IncomingHttpHeaders = {}
  const server = createServer((req, res) => {
    seen = req.headers
    res.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as { port: number }
    const res = await fetch(`http://127.0.0.1:${port}/jobplatform/api/pipeline`, {
      headers: keyHeaders('friend-key')
    })
    expect(res.ok).toBe(true)
  } finally {
    server.close()
  }
  expect(seen['x-user-key']).toBe('friend-key')
  expect(seen['x-hadoku-install']).toBe(ID)
})
