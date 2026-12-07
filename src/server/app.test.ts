import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountImportOverrides, ManagedAccount } from '../shared/types.js'
import type { AppConfig } from './config.js'
import { SecretCipher } from './crypto.js'
import { openDatabase, type WorkbenchDatabase } from './db.js'
import { buildApp, buildModelRestrictionMapping, buildSub2apiCredentialsUpdate, buildSub2apiEmailCredentialUpdate, estimateAccountUsageAvailability, resolveAccountImportDefaults } from './app.js'
import { AccountRepository, JobRepository } from './repositories.js'
import { Sub2APIClient, Sub2APIError } from './sub2api.js'
import { ManualActionRequiredError, OpenAIAuthDriver } from './openai-auth-driver.js'

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function config(directory: string): AppConfig {
  return {
    configPath: 'test', dataDir: directory, adminPassword: 'test-password', masterKey: Buffer.alloc(32, 4),
    sessionSecret: 'a-session-cookie-secret-longer-than-32-characters', sub2apiAdminKey: 'admin-key',
    server: { host: '127.0.0.1', port: 1000, trust_proxy: false, cookie_secure: false },
    auth: { username: 'admin', password: 'test-password', session_idle_minutes: 0, session_absolute_hours: 0, max_failed_attempts: 5, lockout_minutes: 15 },
    security: { master_key: Buffer.alloc(32, 4).toString('base64'), session_secret: 'a-session-cookie-secret-longer-than-32-characters' },
    sub2api: { base_url: 'http://127.0.0.1:9/api/v1', admin_key: 'admin-key', request_timeout_seconds: 3 },
    scheduler: { check_interval_minutes: 5 },
    import_defaults: { model_whitelist: [], model_mapping: {}, concurrency: 3, priority: 50, group_ids: [], load_factor: null, auto_pause_on_expired: true, proxy_policy: 'auto', fixed_proxy_id: null }
  }
}

describe('model restrictions', () => {
  it('keeps whitelist IDs as identity mappings and lets explicit mappings override them', () => {
    expect(buildModelRestrictionMapping(
      ['gpt-5.4', 'o3'],
      { 'gpt-5.4': 'gpt-5.4-codex', 'client-alias': 'gpt-5.4' }
    )).toEqual({
      'gpt-5.4': 'gpt-5.4-codex',
      o3: 'o3',
      'client-alias': 'gpt-5.4'
    })
  })

  it('keeps OAuth account metadata when applying model restrictions', () => {
    expect(buildSub2apiCredentialsUpdate({
      email: 'stale@example.com',
      chatgpt_account_id: 'account-123',
      plan_type: 'plus',
      subscription_expires_at: '2027-01-01T00:00:00Z'
    }, 'Owner@Example.com', { 'gpt-5.4': 'gpt-5.4' })).toEqual({
      email: 'owner@example.com',
      chatgpt_account_id: 'account-123',
      plan_type: 'plus',
      subscription_expires_at: '2027-01-01T00:00:00Z',
      model_mapping: { 'gpt-5.4': 'gpt-5.4' }
    })
  })

  it('backfills an account email without dropping other credential metadata', () => {
    expect(buildSub2apiEmailCredentialUpdate({
      chatgpt_account_id: 'account-123',
      model_mapping: { 'gpt-5.4': 'gpt-5.4' }
    }, 'Owner@Example.com')).toEqual({
      email: 'owner@example.com',
      chatgpt_account_id: 'account-123',
      model_mapping: { 'gpt-5.4': 'gpt-5.4' }
    })
  })

  it('uses account model mappings without merging the global mapping', () => {
    const globalDefaults = {
      modelWhitelist: ['gpt-5.6-sol'], modelMapping: { alias: 'gpt-5.6-sol' }, concurrency: 3, priority: 50,
      groupIds: [1], loadFactor: null, autoPauseOnExpired: true, proxyPolicy: 'auto' as const, fixedProxyId: null
    }
    const overrides = {
      modelWhitelist: ['gpt-5.6-luna'], modelMapping: { 'account-alias': 'gpt-5.6-luna' }, concurrency: 8, priority: 90, groupIds: [], loadFactor: 2,
      autoPauseOnExpired: false, proxyPolicy: 'direct' as const, fixedProxyId: null
    }
    expect(resolveAccountImportDefaults(globalDefaults, overrides)).toEqual(overrides)
    expect(resolveAccountImportDefaults(globalDefaults, { ...overrides, modelMapping: {} }).modelMapping).toEqual({})
    const { modelMapping: _legacyMapping, ...legacyOverrides } = overrides
    expect(resolveAccountImportDefaults(globalDefaults, legacyOverrides as unknown as AccountImportOverrides).modelMapping).toEqual({})
    expect(resolveAccountImportDefaults(globalDefaults, null)).toBe(globalDefaults)
  })
})

describe('administrator session protection', () => {
  async function createSessionApp(authOverrides: Partial<AppConfig['auth']> = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-workbench-session-'))
    const appConfig = config(directory)
    Object.assign(appConfig.auth, authOverrides)
    const db = openDatabase(directory)
    const app = await buildApp(appConfig, db)
    const fixture = { directory, config: appConfig, db, app }
    cleanup.push(async () => {
      await fixture.app.close()
      fixture.db.close()
      fs.rmSync(directory, { recursive: true, force: true })
    })
    return fixture
  }

  function cookieHeader(value: string | string[] | undefined): string {
    const header = Array.isArray(value) ? value[0] : value
    expect(header).toBeTruthy()
    return header!
  }

  async function login(app: Awaited<ReturnType<typeof buildApp>>, remoteAddress = '192.0.2.10') {
    const response = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress,
      payload: { username: 'admin', password: 'test-password' }
    })
    expect(response.statusCode).toBe(200)
    const header = cookieHeader(response.headers['set-cookie'])
    return { cookie: header.split(';')[0], csrfToken: response.json<{ csrfToken: string }>().csrfToken }
  }

  it('upgrades an existing non-expiring session cookie even when its stored dates are old', async () => {
    const { app, db } = await createSessionApp()
    const session = await login(app)
    const oldDate = '2000-01-01T00:00:00.000Z'
    db.prepare('UPDATE sessions SET created_at = ?, last_seen_at = ?, expires_at = ?').run(oldDate, oldDate, oldDate)

    const startedAt = Date.now()
    const restored = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: session.cookie } })
    expect(restored.statusCode).toBe(200)
    expect(restored.headers['cache-control']).toBe('no-store')
    expect(restored.json()).toEqual({ user: { username: 'admin' }, csrfToken: session.csrfToken })
    const renewed = cookieHeader(restored.headers['set-cookie'])
    expect(renewed.split(';')[0]).toBe(session.cookie)
    expect(renewed).toContain('Max-Age=34560000')
    expect(renewed).toContain('HttpOnly')
    expect(renewed).toContain('SameSite=Strict')
    const expires = /(?:^|; )Expires=([^;]+)/.exec(renewed)?.[1]
    expect(expires).toBeDefined()
    const lifetime = 400 * 24 * 60 * 60_000
    expect(new Date(expires!).getTime()).toBeGreaterThanOrEqual(startedAt + lifetime - 1000)
    expect(new Date(expires!).getTime()).toBeLessThanOrEqual(Date.now() + lifetime)
    const stored = db.prepare('SELECT created_at, last_seen_at, expires_at FROM sessions').get() as {
      created_at: string; last_seen_at: string; expires_at: string
    }
    expect(new Date(stored.last_seen_at).getTime()).toBeGreaterThanOrEqual(startedAt)
    expect(stored.created_at).toBe(oldDate)
    expect(stored.expires_at).toBe(oldDate)
  })

  it('keeps the same session valid when the client changes source IP', async () => {
    const { app, db } = await createSessionApp()
    const session = await login(app, '192.0.2.10')
    expect(db.prepare('SELECT source_ip FROM sessions').get()).toEqual({ source_ip: '192.0.2.10' })
    for (const remoteAddress of ['198.51.100.20', '203.0.113.30']) {
      const restored = await app.inject({ method: 'GET', url: '/api/auth/me', remoteAddress, headers: { cookie: session.cookie } })
      expect(restored.statusCode).toBe(200)
      expect(restored.json().csrfToken).toBe(session.csrfToken)
      expect(cookieHeader(restored.headers['set-cookie']).split(';')[0]).toBe(session.cookie)
    }
  })

  it('restores the same session after restarting the app and reopening its database', async () => {
    const fixture = await createSessionApp()
    const session = await login(fixture.app)
    await fixture.app.close()
    fixture.db.close()
    fixture.db = openDatabase(fixture.directory)
    fixture.app = await buildApp(fixture.config, fixture.db)

    const restored = await fixture.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: session.cookie } })
    expect(restored.statusCode).toBe(200)
    expect(restored.json()).toEqual({ user: { username: 'admin' }, csrfToken: session.csrfToken })
    expect(cookieHeader(restored.headers['set-cookie']).split(';')[0]).toBe(session.cookie)
  })

  it('preserves a finite absolute deadline and rejects the session after that deadline', async () => {
    const { app, db } = await createSessionApp({ session_absolute_hours: 1 })
    const session = await login(app)
    const deadline = new Date(Date.now() + 15 * 60_000).toISOString()
    db.prepare('UPDATE sessions SET expires_at = ?').run(deadline)

    const active = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: session.cookie } })
    expect(active.statusCode).toBe(200)
    expect(active.headers['set-cookie']).toBeUndefined()
    expect(db.prepare('SELECT expires_at FROM sessions').get()).toEqual({ expires_at: deadline })

    db.prepare('UPDATE sessions SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString())
    const expired = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: session.cookie } })
    expect(expired.statusCode).toBe(401)
    expect(expired.headers['set-cookie']).toBeUndefined()
    expect(db.prepare('SELECT count(*) AS count FROM sessions').get()).toEqual({ count: 0 })
  })

  it('still rejects idle sessions when an idle limit is explicitly configured', async () => {
    const { app, db } = await createSessionApp({ session_idle_minutes: 30 })
    const session = await login(app)
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: session.cookie } })).statusCode).toBe(200)
    db.prepare('UPDATE sessions SET last_seen_at = ?').run(new Date(Date.now() - 31 * 60_000).toISOString())

    const expired = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: session.cookie } })
    expect(expired.statusCode).toBe(401)
    expect(expired.headers['set-cookie']).toBeUndefined()
    expect(db.prepare('SELECT count(*) AS count FROM sessions').get()).toEqual({ count: 0 })
  })

  it('clears the cookie and revokes only the session that logs out', async () => {
    const { app, db } = await createSessionApp()
    const first = await login(app)
    const second = await login(app)
    const loggedOut = await app.inject({
      method: 'POST', url: '/api/auth/logout',
      headers: { cookie: first.cookie, 'x-csrf-token': first.csrfToken }
    })
    expect(loggedOut.statusCode).toBe(200)
    const cleared = cookieHeader(loggedOut.headers['set-cookie'])
    expect(cleared).toMatch(/^workbench_session=;/)
    expect(cleared).toContain('Max-Age=0')
    expect(cleared).not.toContain('Max-Age=34560000')
    expect(db.prepare('SELECT count(*) AS count FROM sessions').get()).toEqual({ count: 1 })
    const revoked = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: first.cookie } })
    expect(revoked.statusCode).toBe(401)
    expect(revoked.headers['set-cookie']).toBeUndefined()
    const other = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: second.cookie } })
    expect(other.statusCode).toBe(200)
    expect(other.json().csrfToken).toBe(second.csrfToken)
  })

  it('does not renew tampered or revoked-version session cookies', async () => {
    const { app, db } = await createSessionApp()
    const session = await login(app)
    const tampered = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `${session.cookie}x` } })
    expect(tampered.statusCode).toBe(401)
    expect(tampered.headers['set-cookie']).toBeUndefined()
    expect(db.prepare('SELECT count(*) AS count FROM sessions').get()).toEqual({ count: 1 })

    db.prepare('UPDATE auth_runtime_state SET session_version = session_version + 1').run()
    const revoked = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: session.cookie } })
    expect(revoked.statusCode).toBe(401)
    expect(revoked.headers['set-cookie']).toBeUndefined()
    expect(db.prepare('SELECT count(*) AS count FROM sessions').get()).toEqual({ count: 0 })
  })

  it('requires a signed session and CSRF token for writes', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-workbench-app-'))
    const db: WorkbenchDatabase = openDatabase(directory)
    db.prepare("INSERT INTO app_settings(key, value_json, version, updated_at) VALUES ('runtime', ?, 3, ?)")
      .run(JSON.stringify({ importDefaults: { accountNameTemplate: '{email}', notesTemplate: 'legacy', rateMultiplier: 2 } }), new Date().toISOString())
    const app = await buildApp(config(directory), db)
    cleanup.push(async () => {
      await app.close()
      db.close()
      fs.rmSync(directory, { recursive: true, force: true })
    })

    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'test-password' } })
    expect(login.statusCode).toBe(200)
    const body = login.json<{ csrfToken: string }>()
    const setCookie = login.headers['set-cookie']
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';')[0]
    expect(cookie).toContain('workbench_session=')
    expect(String(Array.isArray(setCookie) ? setCookie[0] : setCookie)).toContain('Max-Age=34560000')

    const secondLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'test-password' } })
    expect(secondLogin.statusCode).toBe(200)
    const secondSetCookie = secondLogin.headers['set-cookie']
    const secondCookie = (Array.isArray(secondSetCookie) ? secondSetCookie[0] : secondSetCookie)?.split(';')[0]
    expect(secondCookie).toContain('workbench_session=')
    expect(secondCookie).not.toBe(cookie)
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookie! } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: secondCookie! } })).statusCode).toBe(200)

    const runtimeSettings = await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie: cookie! } })
    expect(runtimeSettings.statusCode).toBe(200)
    expect(runtimeSettings.json().version).toBe(3)
    expect(runtimeSettings.json().value.importDefaults.modelWhitelist).toEqual([])
    expect(runtimeSettings.json().value.importDefaults).not.toHaveProperty('accountNameTemplate')
    expect(runtimeSettings.json().value.importDefaults).not.toHaveProperty('notesTemplate')
    expect(runtimeSettings.json().value.importDefaults).not.toHaveProperty('rateMultiplier')

    const rejected = await app.inject({ method: 'POST', url: '/api/accounts/import/preview', headers: { cookie: cookie! }, payload: { text: 'a@example.com--password--JBSWY3DPEHPK3PXP' } })
    expect(rejected.statusCode).toBe(403)

    const accepted = await app.inject({ method: 'POST', url: '/api/accounts/import/preview', headers: { cookie: cookie!, 'x-csrf-token': body.csrfToken }, payload: { text: 'a@example.com--password--JBSWY3DPEHPK3PXP' } })
    expect(accepted.statusCode).toBe(200)
    expect(accepted.json().validCount).toBe(1)

    const imported = await app.inject({ method: 'POST', url: '/api/accounts/import', headers: { cookie: cookie!, 'x-csrf-token': body.csrfToken }, payload: { text: 'a@example.com--password--JBSWY3DPEHPK3PXP' } })
    expect(imported.statusCode).toBe(201)
    const accountId = imported.json().created[0].id as string
    const rotationDenied = await app.inject({ method: 'POST', url: `/api/accounts/${accountId}/totp/rotate`, headers: { cookie: cookie! } })
    expect(rotationDenied.statusCode).toBe(403)
    const rotation = await app.inject({ method: 'POST', url: `/api/accounts/${accountId}/totp/rotate`, headers: { cookie: cookie!, 'x-csrf-token': body.csrfToken } })
    expect(rotation.statusCode).toBe(202)
    expect(rotation.json().job.type).toBe('rotate_totp')
    const repeatedRotation = await app.inject({ method: 'POST', url: `/api/accounts/${accountId}/totp/rotate`, headers: { cookie: cookie!, 'x-csrf-token': body.csrfToken } })
    expect(repeatedRotation.json().job.id).toBe(rotation.json().job.id)
    const viewDenied = await app.inject({ method: 'POST', url: `/api/accounts/${accountId}/credentials/view`, headers: { cookie: cookie! } })
    expect(viewDenied.statusCode).toBe(403)
    const viewed = await app.inject({ method: 'POST', url: `/api/accounts/${accountId}/credentials/view`, headers: { cookie: cookie!, 'x-csrf-token': body.csrfToken } })
    expect(viewed.statusCode).toBe(200)
    expect(viewed.headers['cache-control']).toBe('no-store, private')
    expect(viewed.json()).toEqual({ email: 'a@example.com', password: 'password', totpSecret: 'JBSWY3DPEHPK3PXP' })
    const importOverrides = {
      modelWhitelist: ['gpt-5.6-luna'], modelMapping: { 'account-alias': 'gpt-5.6-luna' }, concurrency: 6, priority: 70, groupIds: [], loadFactor: null,
      autoPauseOnExpired: true, proxyPolicy: 'auto', fixedProxyId: null
    }
    const queued = await app.inject({ method: 'POST', url: `/api/accounts/${accountId}/authorize/auto`, headers: { cookie: cookie!, 'x-csrf-token': body.csrfToken }, payload: { accountName: 'Primary OpenAI', importOverrides } })
    expect(queued.statusCode).toBe(202)
    expect(queued.json().job.payload).toEqual({ accountName: 'Primary OpenAI', automatic: false })
    expect(db.prepare('SELECT auth_status FROM managed_accounts WHERE id = ?').get(accountId)).toEqual({ auth_status: 'authorizing' })
    const listed = await app.inject({ method: 'GET', url: '/api/accounts', headers: { cookie: cookie! } })
    expect(listed.statusCode).toBe(200)
    expect(listed.json().items[0].sub2apiAccountName).toBe('Primary OpenAI')
    expect(listed.json().items[0].totpRotationStatus).toBe('pending')
    expect(listed.json().items[0].importOverrides).toEqual(importOverrides)
    for (const modelMapping of [{ alias: '' }, { ' ': 'gpt-5.6-luna' }, { alias: 123 }]) {
      const invalidMapping = await app.inject({
        method: 'POST', url: `/api/accounts/${accountId}/authorize/auto`,
        headers: { cookie: cookie!, 'x-csrf-token': body.csrfToken },
        payload: { accountName: 'Primary OpenAI', importOverrides: { ...importOverrides, modelMapping } }
      })
      expect(invalidMapping.statusCode).toBe(400)
    }
    const clearedMapping = await app.inject({
      method: 'POST', url: `/api/accounts/${accountId}/authorize/auto`,
      headers: { cookie: cookie!, 'x-csrf-token': body.csrfToken },
      payload: { accountName: 'Primary OpenAI', importOverrides: { ...importOverrides, modelMapping: {}, modelMappingConfigured: true } }
    })
    expect(clearedMapping.statusCode).toBe(202)
    expect(new AccountRepository(db, new SecretCipher(config(directory).masterKey)).get(accountId)?.importOverrides?.modelMapping).toEqual({})
    expect(new AccountRepository(db, new SecretCipher(config(directory).masterKey)).get(accountId)?.importOverrides?.modelMappingConfigured).toBe(true)
  })
})

describe('account operations', () => {
  async function setup() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-workbench-scheduling-'))
    const appConfig = config(directory)
    const db = openDatabase(directory)
    const app = await buildApp(appConfig, db)
    cleanup.push(async () => { await app.close(); db.close(); fs.rmSync(directory, { recursive: true, force: true }) })
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'test-password' } })
    const setCookie = login.headers['set-cookie']
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)!.split(';')[0]!
    const headers = { cookie, 'x-csrf-token': login.json().csrfToken }
    const repository = new AccountRepository(db, new SecretCipher(appConfig.masterKey))
    const account = repository.create({ email: 'scheduled@example.com', password: 'password', totpSecret: 'JBSWY3DPEHPK3PXP' })
    repository.linkRemote(account.id, { id: 101, name: 'Scheduled', schedulable: true }, null)
    repository.syncRemote(account.id, { id: 101, name: 'Scheduled', five_hour: { utilization: 20, remaining_seconds: 9_000 } })
    repository.markHealth(account.id, { status: 'healthy' })
    const remote = { id: 101, name: 'Scheduled', status: 'active', credentials: { email: account.email } }
    const setSchedulable = vi.spyOn(Sub2APIClient.prototype, 'setAccountSchedulable')
      .mockImplementation(async (_id, schedulable) => ({ ...remote, schedulable }))
    const clearTempUnschedulable = vi.spyOn(Sub2APIClient.prototype, 'clearAccountTempUnschedulable')
      .mockResolvedValue({ message: 'Temp unschedulable cleared successfully' })
    return { app, db, headers, repository, account, remote, setSchedulable, clearTempUnschedulable }
  }

  it('pauses and resumes remote scheduling, immediately updating the remaining-time estimate', async () => {
    const { app, headers, repository, account, setSchedulable } = await setup()
    const url = `/api/accounts/${account.id}/schedulable`
    const before = (await app.inject({ method: 'GET', url: '/api/accounts', headers })).json().usageSummary
    const forbidden = await app.inject({ method: 'POST', url, headers: { cookie: headers.cookie }, payload: { schedulable: false } })
    expect(forbidden.statusCode).toBe(403)
    expect(setSchedulable).not.toHaveBeenCalled()

    const paused = await app.inject({ method: 'POST', url, headers, payload: { schedulable: false } })
    expect(paused.statusCode).toBe(200)
    expect(setSchedulable).toHaveBeenLastCalledWith(101, false)
    expect(paused.json()).toMatchObject({ schedulingPaused: true, sub2apiSchedulable: false, usageFiveHourPercent: 20 })
    expect(repository.get(account.id)?.schedulingPaused).toBe(true)
    const pausedSummary = (await app.inject({ method: 'GET', url: '/api/accounts', headers })).json().usageSummary
    expect(pausedSummary.availability).toMatchObject({ status: 'insufficient_data', sampleCount: 0 })
    expect(pausedSummary.fiveHour).toEqual(before.fiveHour)

    const resumed = await app.inject({ method: 'POST', url, headers, payload: { schedulable: true } })
    expect(resumed.statusCode).toBe(200)
    expect(setSchedulable).toHaveBeenLastCalledWith(101, true)
    expect(resumed.json()).toMatchObject({ schedulingPaused: false, sub2apiSchedulable: true })
    const restored = (await app.inject({ method: 'GET', url: '/api/accounts', headers })).json().usageSummary
    expect(restored.availability).toEqual(before.availability)
  })

  it('leaves scheduling unchanged on remote failure and rejects unsupported requests', async () => {
    const { app, headers, repository, account, setSchedulable } = await setup()
    const url = `/api/accounts/${account.id}/schedulable`
    const invalid = await app.inject({ method: 'POST', url, headers, payload: { schedulable: 'false' } })
    expect(invalid.statusCode).toBe(400)
    const unlinked = repository.create({ email: 'unlinked@example.com', password: 'password', totpSecret: 'JBSWY3DPEHPK3PXP' })
    const unsupported = await app.inject({ method: 'POST', url: `/api/accounts/${unlinked.id}/schedulable`, headers, payload: { schedulable: false } })
    expect(unsupported.statusCode).toBe(400)
    expect(unsupported.json().code).toBe('ACCOUNT_NOT_SYNCED')
    const missing = await app.inject({ method: 'POST', url: '/api/accounts/00000000-0000-4000-8000-000000000000/schedulable', headers, payload: { schedulable: false } })
    expect(missing.statusCode).toBe(404)
    expect(setSchedulable).not.toHaveBeenCalled()
    setSchedulable.mockRejectedValue(new Sub2APIError(502, 'SUB2API_UNAVAILABLE', '无法连接 Sub2API'))
    const failed = await app.inject({ method: 'POST', url, headers, payload: { schedulable: false } })
    expect(failed.statusCode).toBe(502)
    expect(repository.get(account.id)).toMatchObject({ schedulingPaused: false, sub2apiSchedulable: true })
  })

  it.each([
    { linked: true, importFails: false, profile: 'custom' },
    { linked: false, importFails: false, profile: 'custom' },
    { linked: false, importFails: true, profile: 'existing' },
    { linked: true, importFails: false, profile: 'global' }
  ])('imports with the selected configuration only after persisting the confirmed new 2FA: %j', async ({ linked, importFails, profile }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
    const { app, db, headers, repository, account: existing, remote, setSchedulable } = await setup()
    const account = linked ? existing : repository.create({ email: 'new-rotation@example.com', password: 'password', totpSecret: 'JBSWY3DPEHPK3PXP' })
    const newSecret = 'JBSWY3DPEHPK3PXPJBSWY3DP'
    const overrides: AccountImportOverrides = {
      modelWhitelist: ['gpt-5.6-luna'], modelMapping: { alias: 'gpt-5.6-sol' }, modelMappingConfigured: true,
      concurrency: 8, priority: 77, loadFactor: 2, groupIds: [12], autoPauseOnExpired: false, proxyPolicy: 'fixed', fixedProxyId: 9
    }
    const accountName = profile === 'existing' ? account.email : '更换 2FA 后的新名称'
    if (profile === 'global') repository.update(account.id, { importOverrides: overrides })
    const events: string[] = []
    if (linked) repository.setSchedulingPaused(account.id, true)
    const rotated = vi.spyOn(OpenAIAuthDriver.prototype, 'rotateTotp').mockImplementation(async (input) => {
      events.push('rotate')
      for (const step of ['login', 'rotate_totp'] as const) {
        input.onStep?.(step)
        expect(repository.get(account.id)?.totpRotationStep).toBe(step)
      }
      input.onRecoveryRequired?.()
      input.stageSecret(newSecret)
      expect(repository.getSecrets(account.id).totpSecret).toBe('JBSWY3DPEHPK3PXP')
      events.push('confirmed')
      input.onStep?.('save_secret')
      expect(input.saveSecret()).toBe(newSecret)
      expect(repository.getPendingTotpSecret(account.id)).toBeNull()
    })
    vi.spyOn(Sub2APIClient.prototype, 'listOpenAIAccounts').mockResolvedValue({ items: [remote], total: 1 })
    vi.spyOn(Sub2APIClient.prototype, 'listGroups').mockResolvedValue([{ id: 12, name: 'OpenAI 分组', platform: 'openai' }])
    vi.spyOn(Sub2APIClient.prototype, 'listProxies').mockResolvedValue(profile === 'custom' ? [{ id: 9, name: '固定代理', status: 'active' }] : [])
    const generateAuthUrl = vi.spyOn(Sub2APIClient.prototype, 'generateOpenAIAuthUrl').mockImplementation(async () => {
      expect(repository.getSecrets(account.id).totpSecret).toBe(newSecret)
      expect(repository.getPendingTotpSecret(account.id)).toBeNull()
      events.push('oauth-start')
      return { auth_url: 'https://auth.openai.com/authorize?state=after-rotation', session_id: 'rotation-oauth' }
    })
    const authorize = vi.spyOn(OpenAIAuthDriver.prototype, 'authorize').mockImplementation(async (input) => {
      expect(input.totpSecret).toBe(newSecret)
      events.push('authorize-with-new-2fa')
      if (importFails) throw new ManualActionRequiredError('需要人工完成邮箱验证', 'EMAIL_VERIFICATION_REQUIRED')
      return 'http://localhost:1455/auth/callback?code=test-code&state=after-rotation'
    })
    const imported = { ...remote, id: linked ? remote.id : 202, name: accountName }
    const create = vi.spyOn(Sub2APIClient.prototype, 'createFromOAuth').mockResolvedValue(imported)
    const apply = vi.spyOn(Sub2APIClient.prototype, 'applyOAuthCredentials').mockResolvedValue(imported)
    vi.spyOn(Sub2APIClient.prototype, 'exchangeCode').mockResolvedValue({ access_token: 'test-token' })
    const update = vi.spyOn(Sub2APIClient.prototype, 'updateAccount').mockResolvedValue(imported)
    vi.spyOn(Sub2APIClient.prototype, 'clearAccountError').mockResolvedValue(imported)
    setSchedulable.mockImplementation(async (_id, schedulable) => ({ ...imported, schedulable }))
    vi.spyOn(Sub2APIClient.prototype, 'queryAccountUsage').mockResolvedValue({ five_hour: { utilization: 20, remaining_seconds: 9000 } })
    const queued = await app.inject({
      method: 'POST', url: `/api/accounts/${account.id}/totp/rotate`, headers,
      ...(profile === 'existing' ? {} : { payload: { accountName: ` ${accountName} `, importOverrides: profile === 'custom' ? overrides : null } })
    })
    expect(queued.statusCode).toBe(202)
    expect(repository.get(account.id)?.importOverrides).toEqual(profile === 'custom' ? overrides : null)
    await vi.advanceTimersByTimeAsync(2000)
    expect(rotated).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['rotate', 'confirmed'])
    expect(authorize).not.toHaveBeenCalled()
    expect(repository.get(account.id)).toMatchObject({ totpRotationStatus: 'completed', totpRotationStep: 'import_sub2api', totpRotationImportStatus: 'pending', lastAuthorizationStatus: 'pending' })
    const authJob = db.prepare("SELECT payload_json FROM jobs WHERE account_id = ? AND type = 'authorize'").get(account.id) as { payload_json: string }
    expect(JSON.parse(authJob.payload_json)).toMatchObject({ accountName, automatic: false })
    await vi.advanceTimersByTimeAsync(2000)
    expect(events).toEqual(['rotate', 'confirmed', 'oauth-start', 'authorize-with-new-2fa'])
    expect(repository.getSecrets(account.id).totpSecret).toBe(newSecret)
    expect(repository.get(account.id)).toMatchObject({ totpRotationStatus: 'completed', totpRotationImportStatus: importFails ? 'failed' : 'completed', lastAuthorizationStatus: importFails ? 'failed' : 'completed' })
    if (importFails) {
      expect(create).not.toHaveBeenCalled()
      expect(apply).not.toHaveBeenCalled()
      generateAuthUrl.mockResolvedValue({ auth_url: 'https://auth.openai.com/authorize?state=retry-rotation', session_id: 'retry-oauth' })
      authorize.mockResolvedValue('http://localhost:1455/auth/callback?code=retry-code&state=retry-rotation')
      const retry = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/authorize/auto`, headers, payload: { accountName } })
      expect(retry.statusCode).toBe(202)
      expect(repository.get(account.id)?.totpRotationImportStatus).toBe('pending')
      const rotation = new JobRepository(db).latestTotpRotation(account.id)!
      expect(rotation.payload.authorizationJobId).toBe(retry.json().job.id)
      await vi.advanceTimersByTimeAsync(2000)
      expect(repository.get(account.id)).toMatchObject({ totpRotationStatus: 'completed', totpRotationImportStatus: 'completed' })
      expect(rotated).toHaveBeenCalledTimes(1)
      expect(repository.getSecrets(account.id).totpSecret).toBe(newSecret)
    } else {
      expect(repository.get(account.id)?.sub2apiAccountId).toBe(imported.id)
      expect(update).toHaveBeenCalledWith(imported.id, expect.objectContaining({
        name: accountName,
        concurrency: profile === 'custom' ? 8 : 3,
        priority: profile === 'custom' ? 77 : 50,
        group_ids: profile === 'custom' ? [12] : [],
        load_factor: profile === 'custom' ? 2 : null,
        auto_pause_on_expired: profile !== 'custom',
        credentials: expect.objectContaining({ model_mapping: profile === 'custom' ? { 'gpt-5.6-luna': 'gpt-5.6-luna', alias: 'gpt-5.6-sol' } : {} }),
        ...(profile === 'custom' ? { proxy_id: 9 } : {})
      }))
      expect(repository.get(account.id)?.selectedProxyId).toBe(profile === 'custom' ? 9 : null)
      expect(setSchedulable).toHaveBeenLastCalledWith(imported.id, !linked)
      expect(create).toHaveBeenCalledTimes(linked ? 0 : 1)
      expect(apply).toHaveBeenCalledTimes(linked ? 1 : 0)
    }
  })

  it('rejects invalid rotation configuration without changing the account or queuing a task', async () => {
    const { app, db, headers, repository, account } = await setup()
    const before = repository.get(account.id)!
    const overrides: AccountImportOverrides = {
      modelWhitelist: [], modelMapping: {}, concurrency: 3, priority: 50, groupIds: [], loadFactor: null,
      autoPauseOnExpired: true, proxyPolicy: 'direct', fixedProxyId: null
    }
    const url = `/api/accounts/${account.id}/totp/rotate`
    for (const payload of [
      { accountName: ' ' },
      { accountName: 'new', importOverrides: { ...overrides, concurrency: -1 } },
      { accountName: 'new', importOverrides: { ...overrides, modelMapping: { alias: '' } } },
      { accountName: 'new', importOverrides: { ...overrides, proxyPolicy: 'fixed' } }
    ]) {
      expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(400)
    }
    vi.spyOn(Sub2APIClient.prototype, 'listProxies').mockResolvedValue([])
    expect((await app.inject({ method: 'POST', url, headers, payload: {
      accountName: 'new', importOverrides: { ...overrides, proxyPolicy: 'fixed', fixedProxyId: 999 }
    } })).statusCode).toBe(400)
    expect(repository.get(account.id)).toMatchObject({ sub2apiAccountName: before.sub2apiAccountName, importOverrides: before.importOverrides })
    expect(db.prepare('SELECT COUNT(*) AS count FROM jobs WHERE account_id = ?').get(account.id)).toEqual({ count: 0 })
  })

  it('does not queue an import when the 2FA workflow fails', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
    const { app, db, headers, repository, account, remote } = await setup()
    vi.spyOn(Sub2APIClient.prototype, 'listOpenAIAccounts').mockResolvedValue({ items: [remote], total: 1 })
    vi.spyOn(OpenAIAuthDriver.prototype, 'rotateTotp').mockRejectedValue(new ManualActionRequiredError('登录触发安全验证', 'OPENAI_SECURITY_CHALLENGE'))
    const authorize = vi.spyOn(OpenAIAuthDriver.prototype, 'authorize')
    await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/totp/rotate`, headers })
    await vi.advanceTimersByTimeAsync(2000)
    expect(repository.get(account.id)?.totpRotationStatus).toBe('failed')
    expect(repository.getSecrets(account.id).totpSecret).toBe('JBSWY3DPEHPK3PXP')
    expect(db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE account_id = ? AND type = 'authorize'").get(account.id)).toEqual({ count: 0 })
    expect(authorize).not.toHaveBeenCalled()
  })

  it.each(['logout_devices', 'relogin'])('resumes a legacy failure at %s with the saved secret', async (legacyStep) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
    const { app, db, headers, repository, account, remote } = await setup()
    const jobs = new JobRepository(db)
    const newSecret = 'JBSWY3DPEHPK3PXPJBSWY3DP'
    const old = jobs.enqueue({ accountId: account.id, type: 'rotate_totp', payload: { step: legacyStep } })
    repository.stageTotpSecret(account.id, newSecret)
    repository.promoteStagedTotpSecret(account.id)
    jobs.markTotpRotationSecretSaved(old.id)
    jobs.fail(old, 'LEGACY_SESSION_RESET_FAILED', '旧版本后续步骤失败')
    expect(repository.get(account.id)?.totpRotationStep).toBe('save_secret')
    vi.spyOn(Sub2APIClient.prototype, 'listOpenAIAccounts').mockResolvedValue({ items: [remote], total: 1 })
    const rotated = vi.spyOn(OpenAIAuthDriver.prototype, 'rotateTotp').mockImplementation(async (input) => {
      expect(input.secretSaved).toBe(true)
      expect(input.totpSecret).toBe(newSecret)
      expect(input.pendingTotpSecret).toBeNull()
    })
    const retry = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/totp/rotate`, headers })
    expect(retry.json().job.payload.secretSaved).toBe(true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(rotated).toHaveBeenCalledTimes(1)
    expect(repository.get(account.id)).toMatchObject({ totpRotationStatus: 'completed', totpRotationStep: 'import_sub2api', totpRotationImportStatus: 'pending' })
    expect(repository.getSecrets(account.id).totpSecret).toBe(newSecret)
  })

  it('automatically recovers an interrupted activation and blocks ordinary authorization until the secret is saved', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
    const { app, db, headers, repository, account, remote } = await setup()
    const jobs = new JobRepository(db)
    const newSecret = 'JBSWY3DPEHPK3PXPJBSWY3DP'
    vi.spyOn(Sub2APIClient.prototype, 'listOpenAIAccounts').mockResolvedValue({ items: [remote], total: 1 })
    const rotated = vi.spyOn(OpenAIAuthDriver.prototype, 'rotateTotp').mockImplementationOnce(async (input) => {
      input.onStep?.('rotate_totp')
      input.onRecoveryRequired?.()
      input.stageSecret(newSecret)
      throw new ManualActionRequiredError('激活响应中断', 'MFA_ACTIVATE_FAILED')
    }).mockImplementationOnce(async (input) => {
      expect(input.pendingTotpSecret).toBe(newSecret)
      expect(input.secretSaved).toBe(false)
      input.onStep?.('save_secret')
      expect(input.saveSecret()).toBe(newSecret)
    })
    const queued = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/totp/rotate`, headers })
    const jobId = queued.json().job.id
    await vi.advanceTimersByTimeAsync(2000)
    expect(jobs.get(jobId)).toMatchObject({ status: 'pending', attempts: 1, errorCode: 'TOTP_RECOVERY_REQUIRED', payload: { recoveryRequired: true } })
    expect(repository.get(account.id)?.totpRotationError).toContain('旧 2FA 可能已停用')
    expect(repository.getSecrets(account.id).totpSecret).not.toBe(newSecret)
    const denied = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/authorize/auto`, headers, payload: { accountName: 'retry' } })
    expect(denied.statusCode).toBe(409)
    expect(denied.json().code).toBe('TOTP_RECOVERY_REQUIRED')
    expect(db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE account_id = ? AND type = 'authorize'").get(account.id)).toEqual({ count: 0 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(rotated).toHaveBeenCalledTimes(2)
    expect(jobs.get(jobId)).toMatchObject({ status: 'completed', payload: { secretSaved: true, recoveryRequired: false } })
    expect(repository.getSecrets(account.id).totpSecret).toBe(newSecret)
    expect(repository.get(account.id)).toMatchObject({ totpRotationImportStatus: 'pending' })
  })

  it('keeps recovery required after retries are exhausted and carries it into a manual retry', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
    const { app, db, headers, repository, account, remote } = await setup()
    const jobs = new JobRepository(db)
    vi.spyOn(Sub2APIClient.prototype, 'listOpenAIAccounts').mockResolvedValue({ items: [remote], total: 1 })
    const rotated = vi.spyOn(OpenAIAuthDriver.prototype, 'rotateTotp').mockImplementationOnce(async (input) => {
      input.onRecoveryRequired?.()
      throw new ManualActionRequiredError('创建新验证器失败', 'MFA_ENROLL_FAILED')
    }).mockRejectedValue(new ManualActionRequiredError('需要邮箱验证', 'EMAIL_VERIFICATION_REQUIRED'))
    const queued = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/totp/rotate`, headers })
    await vi.advanceTimersByTimeAsync(12_000)
    expect(rotated).toHaveBeenCalledTimes(2)
    expect(jobs.get(queued.json().job.id)).toMatchObject({ status: 'failed', attempts: 2, payload: { recoveryRequired: true } })
    expect(repository.get(account.id)?.totpRotationError).toContain('新 2FA 尚未确认启用')
    const retried = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/totp/rotate`, headers })
    expect(retried.json().job.payload).toMatchObject({ recoveryRequired: true, secretSaved: false })
  })

  it.each([
    { paused: true, recoveryFails: false },
    { paused: false, recoveryFails: false },
    { paused: false, recoveryFails: true }
  ])('clears temporary unschedulability after reauthorization and preserves manual pause: %j', async ({ paused, recoveryFails }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
    const { app, db, headers, repository, account, remote, setSchedulable, clearTempUnschedulable } = await setup()
    repository.setSchedulingPaused(account.id, paused)
    repository.markAuthorizationFailure(account.id, false, 'AUTH_EXPIRED', '授权已失效')
    repository.syncRemote(account.id, { id: remote.id, name: remote.name, status: 'error', schedulable: false })
    const remoteSnapshot = { ...remote, status: 'error', schedulable: false }
    vi.spyOn(Sub2APIClient.prototype, 'listOpenAIAccounts').mockImplementation(async () => ({ items: [{ ...remoteSnapshot }], total: 1 }))
    vi.spyOn(Sub2APIClient.prototype, 'listProxies').mockResolvedValue([])
    vi.spyOn(Sub2APIClient.prototype, 'generateOpenAIAuthUrl').mockResolvedValue({ auth_url: 'https://auth.openai.com/authorize?state=test-state', session_id: 'test-session' })
    vi.spyOn(OpenAIAuthDriver.prototype, 'authorize').mockResolvedValue('http://localhost:1455/auth/callback?code=test-code&state=test-state')
    vi.spyOn(Sub2APIClient.prototype, 'exchangeCode').mockResolvedValue({ access_token: 'test-token' })
    vi.spyOn(Sub2APIClient.prototype, 'applyOAuthCredentials').mockResolvedValue(remote)
    vi.spyOn(Sub2APIClient.prototype, 'updateAccount').mockResolvedValue(remote)
    const clearError = vi.spyOn(Sub2APIClient.prototype, 'clearAccountError').mockImplementation(async () => {
      remoteSnapshot.status = 'active'
      return { ...remoteSnapshot }
    })
    setSchedulable.mockImplementation(async (_id, schedulable) => {
      remoteSnapshot.schedulable = schedulable
      return { ...remoteSnapshot }
    })
    if (recoveryFails) clearTempUnschedulable.mockRejectedValue(new Sub2APIError(502, 'TEMP_UNSCHEDULABLE_CLEAR_FAILED', '清除临时不可调度失败'))
    vi.spyOn(Sub2APIClient.prototype, 'queryAccountUsage').mockResolvedValue({ five_hour: { utilization: 20, remaining_seconds: 9_000 } })
    const queued = await app.inject({ method: 'POST', url: `/api/accounts/${account.id}/authorize/auto`, headers, payload: { accountName: remote.name } })
    expect(queued.statusCode).toBe(202)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(clearTempUnschedulable).toHaveBeenCalledWith(remote.id)
    expect(clearError.mock.invocationCallOrder[0]).toBeLessThan(clearTempUnschedulable.mock.invocationCallOrder[0]!)
    if (recoveryFails) {
      expect(setSchedulable).not.toHaveBeenCalled()
      expect(repository.get(account.id)).toMatchObject({ authStatus: 'reauth_required', sub2apiSchedulable: false, lastErrorCode: 'TEMP_UNSCHEDULABLE_CLEAR_FAILED' })
      expect(new JobRepository(db).get(queued.json().job.id)?.status).not.toBe('completed')
      return
    }
    expect(setSchedulable).toHaveBeenLastCalledWith(101, !paused)
    expect(clearTempUnschedulable.mock.invocationCallOrder[0]).toBeLessThan(setSchedulable.mock.invocationCallOrder[0]!)
    expect(repository.get(account.id)).toMatchObject({ authStatus: 'authorized', healthStatus: 'healthy', schedulingPaused: paused, sub2apiSchedulable: !paused, lastAuthorizationStatus: 'completed' })
    expect(repository.get(account.id)?.sub2apiStatus).not.toBe('error')
  })
})

describe('account usage summary', () => {
  it('excludes both manually paused and remotely paused accounts from the time estimate', () => {
    const active = { usageFiveHourPercent: 10, usageFiveHourRemainingSeconds: 9_000, sub2apiSchedulable: true, schedulingPaused: false } as ManagedAccount
    const pausedLocally = { ...active, schedulingPaused: true, usageFiveHourPercent: 90 }
    const pausedRemotely = { ...active, sub2apiSchedulable: false, usageFiveHourPercent: 95 }
    expect(estimateAccountUsageAvailability([active, pausedLocally, pausedRemotely])).toEqual(estimateAccountUsageAvailability([active]))
    expect(estimateAccountUsageAvailability([pausedLocally, pausedRemotely])).toMatchObject({ status: 'insufficient_data', sampleCount: 0, remainingSeconds: null })
  })

  it('estimates whether current consumption reaches a limit before the window resets', () => {
    const account = (input: Partial<ManagedAccount>) => input as ManagedAccount
    expect(estimateAccountUsageAvailability([account({
      usageFiveHourPercent: 10,
      usageFiveHourRemainingSeconds: 9_000,
      usageSevenDayPercent: null,
      usageSevenDayRemainingSeconds: null
    })])).toEqual({
      status: 'sustainable_until_reset', remainingSeconds: 9_000, limitingWindow: 'five_hour',
      consumptionRatePercentPerHour: 4, sampleCount: 1
    })
    expect(estimateAccountUsageAvailability([account({
      usageFiveHourPercent: 0,
      usageFiveHourRemainingSeconds: 9_000,
      usageSevenDayPercent: null,
      usageSevenDayRemainingSeconds: null
    })])).toEqual({
      status: 'sustainable_until_reset', remainingSeconds: 9_000, limitingWindow: 'five_hour',
      consumptionRatePercentPerHour: 0, sampleCount: 1
    })
    expect(estimateAccountUsageAvailability([
      account({
        usageFiveHourPercent: 10,
        usageFiveHourRemainingSeconds: 9_000,
        usageSevenDayPercent: null,
        usageSevenDayRemainingSeconds: null
      }),
      account({
        usageFiveHourPercent: 10,
        usageFiveHourRemainingSeconds: 9_000,
        usageSevenDayPercent: null,
        usageSevenDayRemainingSeconds: null
      })
    ])).toEqual({
      status: 'sustainable_until_reset', remainingSeconds: 9_000, limitingWindow: 'five_hour',
      consumptionRatePercentPerHour: 4, sampleCount: 2
    })
    expect(estimateAccountUsageAvailability([account({
      usageFiveHourPercent: 40,
      usageFiveHourRemainingSeconds: null,
      usageSevenDayPercent: null,
      usageSevenDayRemainingSeconds: null
    })]).status).toBe('insufficient_data')
  })

  it('excludes exhausted and error accounts from every usage statistic', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-workbench-usage-'))
    const appConfig = config(directory)
    const db = openDatabase(directory)
    const app = await buildApp(appConfig, db)
    cleanup.push(async () => {
      await app.close()
      db.close()
      fs.rmSync(directory, { recursive: true, force: true })
    })

    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'test-password' } })
    expect(login.statusCode).toBe(200)
    const setCookie = login.headers['set-cookie']
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';')[0]
    expect(cookie).toContain('workbench_session=')

    const empty = await app.inject({ method: 'GET', url: '/api/accounts', headers: { cookie: cookie! } })
    expect(empty.statusCode).toBe(200)
    expect(empty.json().usageSummary).toEqual({
      accountCount: 0,
      eligibleAccountCount: 0,
      fiveHour: { averagePercent: null, queriedCount: 0 },
      sevenDay: { averagePercent: null, queriedCount: 0 },
      availability: {
        status: 'insufficient_data', remainingSeconds: null, limitingWindow: null,
        consumptionRatePercentPerHour: null, sampleCount: 0
      }
    })

    const repository = new AccountRepository(db, new SecretCipher(appConfig.masterKey))
    const create = (email: string) => repository.create({ email, password: 'password', totpSecret: 'JBSWY3DPEHPK3PXP' })
    const alpha = create('alpha@example.com')
    const beta = create('beta@example.com')
    create('gamma@example.com')
    const delta = create('delta@example.com')
    const epsilon = create('epsilon@example.com')
    const zeta = create('zeta@example.com')
    const eta = create('eta@example.com')
    repository.linkRemote(alpha.id, { id: 101, name: 'alpha' }, null)
    repository.syncRemote(alpha.id, {
      id: 101,
      five_hour: { utilization: 12.5, remaining_seconds: 17_000 },
      seven_day: { utilization: 25, remaining_seconds: 500_000 }
    })
    repository.markHealth(alpha.id, { status: 'healthy' })
    repository.linkRemote(beta.id, { id: 102, name: 'beta' }, null)
    repository.syncRemote(beta.id, { id: 102, five_hour: { utilization: 100 }, seven_day: { utilization: 50 } })
    repository.linkRemote(delta.id, { id: 103, name: 'delta' }, null)
    db.prepare('UPDATE sub2api_links SET last_snapshot_json = ? WHERE account_id = ?')
      .run('{"five_hour":{"utilization":1e309},"seven_day":{"utilization":75}}', delta.id)
    repository.linkRemote(epsilon.id, { id: 104, name: 'epsilon' }, null)
    repository.syncRemote(epsilon.id, { id: 104, five_hour: { utilization: 30 }, seven_day: { utilization: 100 } })
    repository.linkRemote(zeta.id, { id: 105, name: 'zeta' }, null)
    repository.syncRemote(zeta.id, { id: 105, five_hour: { utilization: 30, remaining_seconds: 9_000 }, seven_day: null })
    repository.markHealth(zeta.id, { status: 'network_error', summary: '网络错误' })
    repository.linkRemote(eta.id, { id: 106, name: 'eta' }, null)
    repository.syncRemote(eta.id, { id: 106, status: 'error', five_hour: { utilization: 60, remaining_seconds: 9_000 }, seven_day: { utilization: 70, remaining_seconds: 400_000 } })
    repository.markHealth(eta.id, { status: 'healthy' })
    repository.syncRemote(eta.id, { id: 106, five_hour: { utilization: 60, remaining_seconds: 9_000 }, seven_day: undefined })
    expect(repository.get(eta.id)?.sub2apiStatus).toBe('error')
    expect(repository.get(eta.id)?.usageSevenDayPercent).toBeNull()

    const all = await app.inject({ method: 'GET', url: '/api/accounts', headers: { cookie: cookie! } })
    expect(all.statusCode).toBe(200)
    expect(all.json().items).toHaveLength(7)
    expect(all.json().usageSummary).toEqual({
      accountCount: 7,
      eligibleAccountCount: 1,
      fiveHour: { averagePercent: 12.5, queriedCount: 1 },
      sevenDay: { averagePercent: 25, queriedCount: 1 },
      availability: {
        status: 'exhausts_before_reset', remainingSeconds: 7_000, limitingWindow: 'five_hour',
        consumptionRatePercentPerHour: 45, sampleCount: 1
      }
    })

    const searched = await app.inject({ method: 'GET', url: '/api/accounts?search=alpha', headers: { cookie: cookie! } })
    expect(searched.statusCode).toBe(200)
    expect(searched.json().items.map((account: { email: string }) => account.email)).toEqual(['alpha@example.com'])
    expect(searched.json().usageSummary).toEqual(all.json().usageSummary)

    const secondPage = await app.inject({ method: 'GET', url: '/api/accounts?page=2&pageSize=2', headers: { cookie: cookie! } })
    expect(secondPage.json()).toMatchObject({ total: 7, page: 2, pageSize: 2 })
    expect(secondPage.json().items).toHaveLength(2)
    expect(secondPage.json().usageSummary).toEqual(all.json().usageSummary)

    const rateLimited = await app.inject({ method: 'GET', url: '/api/accounts?status=rate_limited', headers: { cookie: cookie! } })
    expect(rateLimited.json().items.map((account: { email: string }) => account.email).sort()).toEqual(['beta@example.com', 'delta@example.com', 'epsilon@example.com'])
    expect(rateLimited.json().total).toBe(3)

    const remoteError = await app.inject({ method: 'GET', url: '/api/accounts?status=invalid_credentials', headers: { cookie: cookie! } })
    expect(remoteError.json().items.map((account: { email: string }) => account.email)).toEqual(['eta@example.com'])

    const filtered = await app.inject({ method: 'GET', url: '/api/accounts?search=zeta&status=network_error&page=3&pageSize=2', headers: { cookie: cookie! } })
    expect(filtered.json()).toMatchObject({ total: 1, page: 1, pageSize: 2 })
    expect(filtered.json().items.map((account: { email: string }) => account.email)).toEqual(['zeta@example.com'])

    const invalidPage = await app.inject({ method: 'GET', url: '/api/accounts?pageSize=101', headers: { cookie: cookie! } })
    expect(invalidPage.statusCode).toBe(400)

    repository.markHealth(alpha.id, { status: 'network_error', summary: '网络错误' })
    const allUnhealthy = await app.inject({ method: 'GET', url: '/api/accounts', headers: { cookie: cookie! } })
    expect(allUnhealthy.json().usageSummary.eligibleAccountCount).toBe(0)
    expect(allUnhealthy.json().usageSummary.fiveHour).toEqual({ averagePercent: null, queriedCount: 0 })
    expect(allUnhealthy.json().usageSummary.availability).toEqual({
      status: 'insufficient_data', remainingSeconds: null, limitingWindow: null,
      consumptionRatePercentPerHour: null, sampleCount: 0
    })

    repository.markHealth(alpha.id, { status: 'healthy' })
    repository.markAuthorizationFailure(alpha.id, false, 'REAUTH_FAILED', '重新授权失败')
    const authFailed = await app.inject({ method: 'GET', url: '/api/accounts', headers: { cookie: cookie! } })
    expect(authFailed.json().usageSummary.eligibleAccountCount).toBe(0)

    repository.linkRemote(alpha.id, { id: 101, name: 'alpha' }, null)
    repository.syncRemote(alpha.id, { id: 101, five_hour: { utilization: 12.5, remaining_seconds: 17_000 } })
    repository.markHealth(alpha.id, { status: 'healthy' })
    repository.setSyncStatus(alpha.id, 'remote_missing')
    const remoteMissing = await app.inject({ method: 'GET', url: '/api/accounts', headers: { cookie: cookie! } })
    expect(remoteMissing.json().usageSummary.eligibleAccountCount).toBe(0)
  })
})
