/**
 * The headers a keyed request from a script on this machine sends to the edge:
 * the key, and this machine's installation id as `X-Hadoku-Install` beside it.
 *
 * The edge pages the operator when a key is used from a network it has not
 * seen for that identity, unless the request carries an installation id it
 * already knows. dev-vault creates the id at `~/.config/hadoku/install-id`
 * (XDG_CONFIG_HOME honoured); this only reads it, once per process. No file, or
 * one that is not 32 lowercase hex characters, sends nothing extra.
 *
 * Mirrors hadoku_site's packages/logger/src/install-id.ts.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const INSTALL_ID = /^[0-9a-f]{32}$/

/** @type {Record<string, string> | undefined} */
let cached

/** @returns {Record<string, string>} */
export function installHeaders() {
  if (cached) return cached
  cached = {}
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  const path = join(base, 'hadoku', 'install-id')
  let id
  try {
    id = readFileSync(path, 'utf8').trim()
  } catch (err) {
    // No file is the normal case off a dev machine; one that exists but cannot
    // be read is worth saying once.
    if (err?.code !== 'ENOENT') console.warn(`[install-id] cannot read ${path}: ${err?.code}`)
    return cached
  }
  if (INSTALL_ID.test(id)) cached = { 'X-Hadoku-Install': id }
  return cached
}

/** `X-User-Key` and, where this machine has one, its installation id. */
export function keyHeaders(key) {
  return { 'X-User-Key': key, ...installHeaders() }
}

/** Tests only: forget the id read so far. */
export function resetInstallHeaders() {
  cached = undefined
}
