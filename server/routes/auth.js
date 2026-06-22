// © 2026 Claude Hecker — ISMS Builder V 1.29 — AGPL-3.0
'use strict'
const express = require('express')
const router = express.Router()
const fs = require('fs')
const path = require('path')
const { requireAuth, authorize, signToken, getSessionFromReq } = require('../auth')
const entraAuth = require('../entraAuth')
const auditStore = require('../db/auditStore')

const DATA_DIR       = process.env.DATA_DIR || path.join(__dirname, '../../data')
const FLAG_FILE      = path.join(DATA_DIR, '.demo_reset_done')
const DEMO_LANG_FILE = path.join(DATA_DIR, '.demo_lang_set')

// ── Demo-Reset-Status (öffentlich, kein Login erforderlich) ──
router.get('/auth/demo-reset-done', (req, res) => {
  res.json({ active: fs.existsSync(FLAG_FILE) })
})

// ── Sprach-Konfiguration (öffentlich — wird von Login-Seite benötigt) ──
router.get('/auth/language-config', (req, res) => {
  try {
    const orgSettings = require('../db/orgSettingsStore').get()
    const cfg = orgSettings.languageConfig || {}
    res.json({
      available: Array.isArray(cfg.available) && cfg.available.length ? cfg.available : ['de', 'en', 'fr', 'nl'],
      default:   cfg.default || 'en',
    })
  } catch {
    res.json({ available: ['de', 'en', 'fr', 'nl'], default: 'en' })
  }
})

// ── Demo-Sprache nötig? (öffentlich) ──
router.get('/auth/demo-lang-needed', (req, res) => {
  res.json({ needed: !fs.existsSync(DEMO_LANG_FILE) })
})

// ── Auth Provider Discovery (öffentlich) ──
router.get('/auth/providers', (req, res) => {
  const cfg = entraAuth.getConfig()
  res.json({ local: cfg.localEnabled, entra: cfg.enabled })
})

// ── Entra SSO Login Start ──
router.get('/auth/entra/login', async (req, res) => {
  const cfg = entraAuth.getConfig()
  if (!cfg.enabled) return res.status(404).json({ error: 'Entra auth disabled' })
  if (!cfg.clientId || !cfg.redirectUri) return res.status(500).json({ error: 'Entra auth misconfigured' })

  const tx = entraAuth.createTransaction()
  const txCookie = entraAuth.packTx(tx)
  res.cookie('sm_oidc', txCookie, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 10 * 60 * 1000
  })
  res.redirect(entraAuth.buildAuthUrl(tx, cfg))
})

// ── Entra SSO Callback + JIT ──
router.get('/auth/entra/callback', async (req, res) => {
  const cfg = entraAuth.getConfig()
  if (!cfg.enabled) return res.status(404).json({ error: 'Entra auth disabled' })

  entraAuth.debugLog('callback received', {
    hasState: !!req.query.state,
    hasCode: !!req.query.code,
    cookiePresent: !!entraAuth.readCookie(req, 'sm_oidc')
  })

  const state = req.query.state
  const code = req.query.code
  if (!state || !code) return res.redirect('/ui/login.html?error=sso_missing_code')

  const rawTx = entraAuth.readCookie(req, 'sm_oidc')
  const tx = entraAuth.unpackTx(rawTx)
  if (!tx || !tx.state || tx.state !== state) {
    res.clearCookie('sm_oidc', { path: '/' })
    entraAuth.debugLog('callback rejected due to invalid state', {
      expectedState: tx && tx.state ? '[present]' : '[missing]',
      receivedState: state ? '[present]' : '[missing]'
    })
    return res.redirect('/ui/login.html?error=sso_invalid_state')
  }
  if (Date.now() - Number(tx.createdAt || 0) > 10 * 60 * 1000) {
    res.clearCookie('sm_oidc', { path: '/' })
    entraAuth.debugLog('callback rejected because transaction expired', {
      createdAt: tx.createdAt,
      ageMs: Date.now() - Number(tx.createdAt || 0)
    })
    return res.redirect('/ui/login.html?error=sso_expired')
  }

  try {
    const claims = await entraAuth.getClaimsFromEntra(req, tx, cfg)
    const grants = entraAuth.resolveGrants(claims, cfg)
    if (grants.error) {
      res.clearCookie('sm_oidc', { path: '/' })
      entraAuth.debugLog('callback rejected by grant resolution', {
        error: grants.error,
        issuer: claims.iss || '',
        sub: claims.sub || '',
        email: claims.preferred_username || claims.email || '',
        groups: Array.isArray(claims.groups) ? claims.groups : [],
        strictMapping: cfg.strictMapping,
        requireGroups: cfg.requireGroups,
        mappingFile: process.env.AUTH_ENTRA_MAPPING_FILE || '',
        hasInlineMapping: !!process.env.AUTH_ENTRA_GROUP_MAP_JSON
      })
      return res.redirect('/ui/login.html?error=sso_mapping_denied')
    }
    if (!cfg.jitEnabled) {
      res.clearCookie('sm_oidc', { path: '/' })
      entraAuth.debugLog('callback rejected because JIT is disabled', {
        issuer: claims.iss || '',
        sub: claims.sub || '',
        email: claims.preferred_username || claims.email || ''
      })
      return res.redirect('/ui/login.html?error=sso_jit_disabled')
    }

    const rbac = require('../rbacStore')
    const email = claims.preferred_username || claims.email || ''
    if (!email) {
      res.clearCookie('sm_oidc', { path: '/' })
      entraAuth.debugLog('callback rejected because email is missing', {
        issuer: claims.iss || '',
        sub: claims.sub || '',
        groups: Array.isArray(claims.groups) ? claims.groups : []
      })
      return res.redirect('/ui/login.html?error=sso_missing_email')
    }

    const baseUsername = entraAuth.usernameFromClaims(claims)
    const existingByExternal = rbac.getUsernameByExternalId(claims.iss || '', claims.sub || '')
    const existingByEmail = rbac.getUsernameByEmail(email)
    const targetUsername = existingByExternal || existingByEmail || baseUsername

    entraAuth.debugLog('callback provisioning user', {
      existingByExternal,
      existingByEmail,
      targetUsername,
      role: grants.role,
      domain: grants.domain,
      functions: grants.functions,
      email,
      issuer: claims.iss || '',
      sub: claims.sub || ''
    })

    const user = await rbac.upsertExternalUser({
      username: targetUsername,
      email,
      domain: grants.domain,
      role: grants.role,
      functions: grants.functions,
      externalIssuer: claims.iss || '',
      externalId: claims.sub || '',
      displayName: claims.name || ''
    })

    const token = signToken({
      username: user.username,
      role: user.role,
      domain: user.domain,
      functions: user.functions || []
    })
    res.cookie('sm_session', token, { httpOnly: true, sameSite: 'strict', path: '/' })
    res.clearCookie('sm_oidc', { path: '/' })
    entraAuth.debugLog('callback completed successfully', {
      username: user.username,
      displayName: user.displayName || '',
      role: user.role,
      domain: user.domain,
      functions: user.functions || []
    })
    // Log successful SSO login
    await auditStore.append({
      user: user.email,
      action: 'login',
      resource: 'user',
      resourceId: user.username,
      detail: `SSO login (Entra) | Role: ${user.role} | Domain: ${user.domain}`
    })
    res.redirect('/ui/index.html')
  } catch (e) {
    res.clearCookie('sm_oidc', { path: '/' })
    entraAuth.debugLog('callback failed with exception', {
      message: e && e.message ? e.message : String(e),
      stack: e && e.stack ? String(e.stack).split('\n').slice(0, 5).join(' | ') : ''
    })
    res.redirect('/ui/login.html?error=sso_callback_failed')
  }
})

// Login
router.post('/login', async (req, res) => {
  const cfg = entraAuth.getConfig()
  if (!cfg.localEnabled) {
    return res.status(403).json({ error: 'Local login disabled' })
  }

  const { email, username: usernameField, password, totp } = req.body || {}
  const rbac = require('../rbacStore')

  let userRaw = null
  if (email) {
    const uname = rbac.getUsernameByEmail(email)
    if (uname) userRaw = rbac.getUserByUsername(uname)
  } else if (usernameField) {
    userRaw = rbac.getUserByUsername(usernameField)
  }
  if (!userRaw) {
    return res.status(401).json({ error: 'Invalid credentials' })
  }

  const passwordOk = await rbac.verifyPassword(userRaw.username, password || '')
  if (!passwordOk) {
    return res.status(401).json({ error: 'Invalid credentials' })
  }

  const secret = userRaw.totpSecret || ''
  const has2FA = secret.length > 0 && userRaw.totpVerified === true
  if (has2FA) {
    if (!totp) {
      return res.status(401).json({ error: '2FA required', twoFactorRequired: true, domain: userRaw.domain, username: userRaw.username })
    }
    try {
      let valid
      if (process.env.ISMS_TEST_TOTP_FIXED === '1') {
        valid = String(totp) === '123456'
      } else {
        const { verifyTotp } = require('../totp')
        valid = verifyTotp(secret, totp)
      }
      if (!valid) {
        return res.status(401).json({ error: 'Ungültiger 2FA-Code', twoFactorRequired: true })
      }
    } catch (e) {
      return res.status(500).json({ error: '2FA-Verifizierung fehlgeschlagen' })
    }
  } else {
    const orgCfg = require('../db/orgSettingsStore').get()
    if (orgCfg.require2FA) {
      return res.status(403).json({
        error: '2FA ist für alle Benutzer verpflichtend. Bitte kontaktiere den Administrator, um 2FA für deinen Account einzurichten.',
        code: 'ENFORCE_2FA',
      })
    }
  }

  const functions = userRaw.functions || []
  const token = signToken({ username: userRaw.username, role: userRaw.role, domain: userRaw.domain, functions })
  res.cookie('sm_session', token, { httpOnly: true, sameSite: 'strict', path: '/' })

  // Log successful local login
  await auditStore.append({
    user: userRaw.email,
    action: 'login',
    resource: 'user',
    resourceId: userRaw.username,
    detail: `Local login${has2FA ? ' with 2FA' : ''} | Role: ${userRaw.role} | Domain: ${userRaw.domain}`
  })

  // Nach Admin-Login: Demo-Reset-Flag löschen (Banner auf Login-Seite ausblenden)
  if (userRaw.role === 'admin' && fs.existsSync(FLAG_FILE)) {
    try { fs.unlinkSync(FLAG_FILE) } catch {}
  }

  // Admin-Erstlogin: Demo-Sprache noch nicht gewählt?
  const needsDemoLang = userRaw.role === 'admin' && !fs.existsSync(DEMO_LANG_FILE)

  return res.json({ username: userRaw.username, displayName: userRaw.displayName || '', role: userRaw.role, domain: userRaw.domain, functions, has2FA, needsDemoLang })
})

// Who am I
router.get('/whoami', (req, res) => {
  const sess = getSessionFromReq(req)
  if (!sess) return res.status(401).json({ error: 'Not authenticated' })
  const rbac = require('../rbacStore')
  const user = rbac.getUserByUsername(sess.username)
  const has2FA = !!(user && user.totpSecret && user.totpSecret.length > 0 && user.totpVerified === true)
  // functions: JWT-Payload ist Source of Truth; falls user-Record neuere Funktionen hat, diese vorziehen
  const functions = (user && user.functions) ? user.functions : (sess.functions || [])
  const displayName = user && user.displayName ? user.displayName : (sess.displayName || '')
  res.json({ ...sess, displayName, functions, has2FA })
})

// Logout — GET (Legacy) und POST (UI seit app.js fetch-Aufruf)
// Die UI ruft fetch('/logout', { method: 'POST' }) auf. GET bleibt für Direktaufrufe.
router.get('/logout', async (req, res) => {
  const sess = getSessionFromReq(req)
  if (sess) {
    await auditStore.append({
      user: sess.username,
      action: 'logout',
      resource: 'user',
      resourceId: sess.username,
      detail: 'User logout'
    })
  }
  res.clearCookie('sm_session')
  res.json({ ok: true })
})
router.post('/logout', async (req, res) => {
  const sess = getSessionFromReq(req)
  if (sess) {
    await auditStore.append({
      user: sess.username,
      action: 'logout',
      resource: 'user',
      resourceId: sess.username,
      detail: 'User logout'
    })
  }
  res.clearCookie('sm_session')
  res.json({ ok: true })
})

// ── Eigenes Passwort ändern ──
router.put('/me/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {}
  if (!currentPassword || !newPassword || newPassword.length < 6) {
    return res.status(400).json({ error: 'Aktuelles und neues Passwort erforderlich (min. 6 Zeichen).' })
  }
  const rbac = require('../rbacStore')
  const ok = await rbac.verifyPassword(req.user, currentPassword)
  if (!ok) return res.status(401).json({ error: 'Aktuelles Passwort ist falsch.' })
  await rbac.setPasswordHash(req.user, newPassword)
  res.json({ ok: true })
})

// ── 2FA-Endpoints ──
try {
  const twofaSetup = require('../2faSetup')
  const { verifyTotp } = require('../totp')

  router.get('/2fa/setup', requireAuth, async (req, res) => {
    const username = req.query.username || req.user
    if (username !== req.user && req.roleRank < 4) {
      return res.status(403).json({ error: 'Forbidden' })
    }
    const prov = await twofaSetup.setupForUser(username)
    if (!prov) return res.status(404).json({ error: 'User not found' })
    res.json(prov)
  })

  router.post('/2fa/verify', requireAuth, async (req, res) => {
    const { token } = req.body || {}
    const rbac = require('../rbacStore')
    const user = rbac.getUserByUsername(req.user)
    if (!user || !user.totpSecret) {
      return res.status(400).json({ error: 'Kein 2FA-Secret gefunden. Bitte zuerst /2fa/setup aufrufen.' })
    }
    if (!verifyTotp(user.totpSecret, token)) {
      return res.status(401).json({ error: 'Ungültiger Code' })
    }
    rbac.confirmTotpVerified(req.user)
    res.json({ ok: true, message: '2FA erfolgreich aktiviert' })
  })

  router.delete('/2fa', requireAuth, async (req, res) => {
    const username = req.query.username || req.user
    if (username !== req.user && req.roleRank < 4) {
      return res.status(403).json({ error: 'Forbidden' })
    }
    const ok = await twofaSetup.disableForUser(username)
    if (!ok) return res.status(404).json({ error: 'User not found' })
    res.json({ ok: true, message: '2FA deaktiviert' })
  })
} catch (e) {
  console.warn('2FA-Modul nicht verfügbar:', e.message)
}

module.exports = router
