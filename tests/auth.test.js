'use strict'
const { createTestDataDir, removeTestDataDir } = require('./setup/testEnv')

let dataDir, app, request

beforeAll(() => {
  dataDir = createTestDataDir()
  process.env.DATA_DIR   = dataDir
  process.env.JWT_SECRET = 'jest-test-secret-auth'
  process.env.NODE_ENV   = 'test'
  process.env.STORAGE_BACKEND = 'json'
  app     = require('../server/index.js')
  request = require('supertest')
})

afterAll(() => removeTestDataDir(dataDir))

// ─── Login ────────────────────────────────────────────────────────────────────

describe('POST /login', () => {
  test('login mit korrekten Zugangsdaten → 200 + Cookie', async () => {
    const res = await request(app).post('/login').send({ username: 'admin', password: 'adminpass' })
    expect(res.status).toBe(200)
    expect(res.body.username).toBe('admin')
    expect(res.body.role).toBe('admin')
    const cookies = res.headers['set-cookie']
    expect(cookies).toBeDefined()
    expect(cookies[0]).toMatch(/sm_session=/)
  })

  test('login per E-Mail → 200', async () => {
    const res = await request(app).post('/login').send({ email: 'admin@test.local', password: 'adminpass' })
    expect(res.status).toBe(200)
    expect(res.body.username).toBe('admin')
  })

  test('falsches Passwort → 401', async () => {
    const res = await request(app).post('/login').send({ username: 'admin', password: 'falsch' })
    expect(res.status).toBe(401)
    expect(res.body.error).toBeDefined()
  })

  test('unbekannter Nutzer → 401', async () => {
    const res = await request(app).post('/login').send({ username: 'nobody', password: 'x' })
    expect(res.status).toBe(401)
  })

  test('fehlendes Passwort → 401', async () => {
    const res = await request(app).post('/login').send({ username: 'admin' })
    expect(res.status).toBe(401)
  })

  test('alle Testrollen können sich einloggen', async () => {
    const creds = [
      { username: 'editor',       password: 'editorpass'  },
      { username: 'reader',       password: 'readerpass'  },
      { username: 'auditor',      password: 'auditorpass' },
      { username: 'contentowner', password: 'copass'      },
    ]
    for (const c of creds) {
      const res = await request(app).post('/login').send(c)
      expect(res.status).toBe(200)
    }
  })
})

// ─── Geschützte Routen ohne Auth ──────────────────────────────────────────────

describe('Authentifizierungsschutz', () => {
  test('GET /templates ohne Cookie → 401', async () => {
    const res = await request(app).get('/templates')
    expect(res.status).toBe(401)
  })

  test('GET /risks ohne Cookie → 401', async () => {
    const res = await request(app).get('/risks')
    expect(res.status).toBe(401)
  })

  test('GET /dashboard ohne Cookie → 401', async () => {
    const res = await request(app).get('/dashboard')
    expect(res.status).toBe(401)
  })
})

// ─── Whoami ───────────────────────────────────────────────────────────────────

describe('GET /whoami', () => {
  let cookie

  beforeAll(async () => {
    const res = await request(app).post('/login').send({ username: 'editor', password: 'editorpass' })
    cookie = res.headers['set-cookie'][0].split(';')[0]
  })

  test('gibt eingeloggten Nutzer zurück inkl. has2FA', async () => {
    const res = await request(app).get('/whoami').set('Cookie', cookie)
    expect(res.status).toBe(200)
    expect(res.body.username).toBe('editor')
    expect(res.body.role).toBe('editor')
    expect(res.body).toHaveProperty('has2FA')
  })

  test('ohne Cookie → 401', async () => {
    const res = await request(app).get('/whoami')
    expect(res.status).toBe(401)
  })
})

// ─── Session-Persistenz: login.html darf aktive Session nicht löschen ─────────
// Regression: res.clearCookie wurde früher bedingungslos aufgerufen wenn
// login.html ausgeliefert wurde → alle nachfolgenden API-Calls lieferten 401.

describe('Session-Persistenz: login.html löscht keine aktive Session', () => {
  let cookie

  beforeAll(async () => {
    const res = await request(app).post('/login').send({ username: 'admin', password: 'adminpass' })
    cookie = res.headers['set-cookie'][0].split(';')[0]
  })

  test('GET /ui/login.html mit gültiger Session → kein Set-Cookie das sm_session löscht', async () => {
    const res = await request(app).get('/ui/login.html').set('Cookie', cookie)
    const setCookies = res.headers['set-cookie'] || []
    const clears = setCookies.filter(c =>
      c.startsWith('sm_session=;') ||
      c.includes('sm_session=; ') ||
      (c.includes('sm_session') && c.includes('Expires=Thu, 01 Jan 1970'))
    )
    expect(clears).toHaveLength(0)
  })

  test('GET /whoami nach GET /ui/login.html → Session noch gültig (Regressionstest #clearCookie)', async () => {
    await request(app).get('/ui/login.html').set('Cookie', cookie)
    const res = await request(app).get('/whoami').set('Cookie', cookie)
    expect(res.status).toBe(200)
    expect(res.body.username).toBe('admin')
  })

  test('GET /ui/login.html ohne Session → Set-Cookie löscht sm_session (Schutz gegen stale JWT)', async () => {
    const res = await request(app).get('/ui/login.html')
    const setCookies = res.headers['set-cookie'] || []
    const clears = setCookies.filter(c => c.includes('sm_session'))
    expect(clears.length).toBeGreaterThan(0)
  })
})

// ─── Logout ───────────────────────────────────────────────────────────────────

describe('GET /logout', () => {
  test('löscht Cookie und gibt ok zurück', async () => {
    const loginRes = await request(app).post('/login').send({ username: 'admin', password: 'adminpass' })
    const cookie = loginRes.headers['set-cookie'][0].split(';')[0]

    const res = await request(app).get('/logout').set('Cookie', cookie)
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
  })
})

// ─── Entra SSO (Hybrid) + JIT ───────────────────────────────────────────────

describe('Entra SSO + JIT', () => {
  afterEach(() => {
    delete process.env.AUTH_ENTRA_ENABLED
    delete process.env.AUTH_LOCAL_ENABLED
    delete process.env.AUTH_ENTRA_CLIENT_ID
    delete process.env.AUTH_ENTRA_CLIENT_SECRET
    delete process.env.AUTH_ENTRA_TENANT_ID
    delete process.env.AUTH_ENTRA_REDIRECT_URI
    delete process.env.AUTH_ENTRA_GROUP_MAP_JSON
    delete process.env.AUTH_ENTRA_TEST_CLAIMS_JSON
    delete process.env.AUTH_ENTRA_JIT_SYNC_MODE
    delete process.env.AUTH_ENTRA_STRICT_MAPPING
  })

  test('GET /auth/providers zeigt Hybrid-Provider korrekt an', async () => {
    process.env.AUTH_ENTRA_ENABLED = 'true'
    process.env.AUTH_LOCAL_ENABLED = 'true'

    const res = await request(app).get('/auth/providers')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ local: true, entra: true })
  })

  test('Callback legt JIT-User an, mappt Rechte und setzt Session-Cookie', async () => {
    process.env.AUTH_ENTRA_ENABLED = 'true'
    process.env.AUTH_LOCAL_ENABLED = 'true'
    process.env.AUTH_ENTRA_CLIENT_ID = 'test-client-id'
    process.env.AUTH_ENTRA_CLIENT_SECRET = 'test-client-secret'
    process.env.AUTH_ENTRA_TENANT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    process.env.AUTH_ENTRA_REDIRECT_URI = 'http://localhost/auth/entra/callback'
    process.env.AUTH_ENTRA_JIT_SYNC_MODE = 'create-and-update'
    process.env.AUTH_ENTRA_STRICT_MAPPING = 'true'
    process.env.AUTH_ENTRA_GROUP_MAP_JSON = JSON.stringify({
      '11111111-1111-1111-1111-111111111111': {
        role: 'editor',
        domain: 'IT',
        functions: ['ciso']
      }
    })
    process.env.AUTH_ENTRA_TEST_CLAIMS_JSON = JSON.stringify({
      sub: 'entra-sub-001',
      iss: 'https://login.microsoftonline.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/v2.0',
      email: 'new.sso.user@test.local',
      preferred_username: 'new.sso.user@test.local',
      name: 'New SSO User',
      groups: ['11111111-1111-1111-1111-111111111111']
    })

    const start = await request(app).get('/auth/entra/login')
    expect(start.status).toBe(302)
    const loc = start.headers.location || ''
    const state = new URL(loc).searchParams.get('state')
    expect(state).toBeTruthy()

    const oidcCookie = (start.headers['set-cookie'] || []).find(c => c.startsWith('sm_oidc='))
    expect(oidcCookie).toBeDefined()

    const callback = await request(app)
      .get(`/auth/entra/callback?code=fake-code&state=${encodeURIComponent(state)}`)
      .set('Cookie', oidcCookie)

    expect(callback.status).toBe(302)
    expect(callback.headers.location).toBe('/ui/index.html')

    const setCookies = callback.headers['set-cookie'] || []
    const smSession = setCookies.find(c => c.startsWith('sm_session='))
    expect(smSession).toBeDefined()

    const sessionCookie = smSession.split(';')[0]
    const whoami = await request(app).get('/whoami').set('Cookie', sessionCookie)
    expect(whoami.status).toBe(200)
    expect(whoami.body.username).toBe('new.sso.user')
    expect(whoami.body.role).toBe('editor')
    expect(whoami.body.domain).toBe('IT')
    expect(Array.isArray(whoami.body.functions)).toBe(true)
    expect(whoami.body.functions).toContain('ciso')
  })
})
