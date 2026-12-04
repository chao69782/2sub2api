import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from './config.js'

const directories: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-config-'))
  directories.push(directory)
  const configPath = path.join(directory, 'config.yaml')
  const config = YAML.parse(fs.readFileSync('config.example.yaml', 'utf8'))
  config.auth.password = 'password: # "特殊字符"\nsecond line'
  config.security.master_key = Buffer.alloc(32, 7).toString('base64')
  config.security.session_secret = 'test-session-secret'
  config.sub2api.admin_key = 'test-admin-key'
  vi.stubEnv('APP_CONFIG_FILE', configPath)
  vi.stubEnv('DATA_DIR', directory)
  return { config, configPath, directory }
}

describe('YAML configuration', () => {
  it('loads all credentials from a single YAML file, preserving password characters', () => {
    const { config, configPath, directory } = fixture()
    fs.writeFileSync(configPath, YAML.stringify(config))
    const loaded = loadConfig()
    expect(loaded.adminPassword).toBe(config.auth.password)
    expect(loaded.masterKey).toEqual(Buffer.alloc(32, 7))
    expect(loaded.sessionSecret).toBe(config.security.session_secret)
    expect(loaded.sub2apiAdminKey).toBe(config.sub2api.admin_key)
    expect(loaded.dataDir).toBe(directory)
    expect(loaded.auth.session_idle_minutes).toBe(0)
    expect(fs.readdirSync(directory)).toEqual(['config.yaml'])
  })

  it('supports a password hash and a hexadecimal master key in YAML', () => {
    const { config, configPath } = fixture()
    delete config.auth.password
    config.auth.password_hash = '$argon2id$test-hash'
    config.security.master_key = Buffer.alloc(32, 8).toString('hex')
    fs.writeFileSync(configPath, YAML.stringify(config))
    const loaded = loadConfig()
    expect(loaded.adminPassword).toBeNull()
    expect(loaded.auth.password_hash).toBe(config.auth.password_hash)
    expect(loaded.masterKey).toEqual(Buffer.alloc(32, 8))
  })

  it.each(['missing', 'both'])('rejects %s password configuration', (mode) => {
    const { config, configPath } = fixture()
    if (mode === 'missing') delete config.auth.password
    else config.auth.password_hash = 'hash'
    fs.writeFileSync(configPath, YAML.stringify(config))
    expect(() => loadConfig()).toThrow('Configure exactly one of auth.password or auth.password_hash')
  })

  it('rejects legacy file-only configuration even if the secret file exists', () => {
    const { config, configPath, directory } = fixture()
    fs.writeFileSync(path.join(directory, 'legacy.txt'), 'legacy-secret')
    for (const [section, field] of [['auth', 'password'], ['security', 'master_key'], ['security', 'session_secret'], ['sub2api', 'admin_key']]) {
      delete config[section][field]
      config[section][`${field}_file`] = path.join(directory, 'legacy.txt')
    }
    fs.writeFileSync(configPath, YAML.stringify(config))
    expect(() => loadConfig()).toThrow()
  })

  it.each(['', 'too-short'])('rejects an invalid master key (%j)', (key) => {
    const { config, configPath } = fixture()
    config.security.master_key = key
    fs.writeFileSync(configPath, YAML.stringify(config))
    expect(() => loadConfig()).toThrow()
  })

  it.each(['session_secret', 'admin_key'])('rejects an empty %s', (field) => {
    const { config, configPath } = fixture()
    config[field === 'admin_key' ? 'sub2api' : 'security'][field] = '   '
    fs.writeFileSync(configPath, YAML.stringify(config))
    expect(() => loadConfig()).toThrow()
  })
})
