'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { jwtVerify, createRemoteJWKSet } = require('jose')
const { ROLE_RANK } = require('./auth')

function boolEnv(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  return String(raw).toLowerCase() === 'true'
}

function debugEnabled() {
  return boolEnv('AUTH_ENTRA_DEBUG', false) || boolEnv('AUTH_ENTRA_DEBUG_LOGGING', false)
}

function debugLog(message, details) {
  if (!debugEnabled()) return
  if (details === undefined) {
    console.log(`[entra-debug] ${message}`)
    return
  }
  try {
    console.log(`[entra-debug] ${message}`, details)
  } catch {
    console.log(`[entra-debug] ${message}`)
  }
}

function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function sha256base64url(input) {
  const hash = crypto.createHash('sha256').update(input).digest()
  return base64url(hash)
}

function randomBase64Url(size = 32) {
  return base64url(crypto.randomBytes(size))
}

function readCookie(req, name) {
  const cookie = req.headers.cookie || ''
  const match = cookie.match(new RegExp(`(?:^|; )${name}=([^;]+)`))
  return match ? match[1] : null
}

function signTx(payloadB64) {
  const secret = process.env.JWT_SECRET || 'isms-default-oidc-secret'
  return base64url(crypto.createHmac('sha256', secret).update(payloadB64).digest())
}

function packTx(data) {
  const payload = base64url(JSON.stringify(data))
  const sig = signTx(payload)
  return `${payload}.${sig}`
}

function unpackTx(value) {
  if (!value || !value.includes('.')) return null
  const [payload, sig] = value.split('.')
  if (!payload || !sig) return null
  if (signTx(payload) !== sig) return null
  try {
    return JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  } catch {
    return null
  }
}

function getConfig() {
  const tenantId = process.env.AUTH_ENTRA_TENANT_ID || 'common'
  const clientId = process.env.AUTH_ENTRA_CLIENT_ID || ''
  const clientSecret = process.env.AUTH_ENTRA_CLIENT_SECRET || ''
  const redirectUri = process.env.AUTH_ENTRA_REDIRECT_URI || ''
  const scope = process.env.AUTH_ENTRA_SCOPE || 'openid profile email'
  const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`
  return {
    enabled: boolEnv('AUTH_ENTRA_ENABLED', false),
    localEnabled: boolEnv('AUTH_LOCAL_ENABLED', true),
    tenantId,
    clientId,
    clientSecret,
    redirectUri,
    scope,
    issuer,
    authorizeEndpoint: `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`,
    tokenEndpoint: `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
    jwksUri: `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`,
    strictMapping: boolEnv('AUTH_ENTRA_STRICT_MAPPING', true),
    requireGroups: boolEnv('AUTH_ENTRA_REQUIRE_GROUPS', false),
    jitEnabled: boolEnv('AUTH_ENTRA_JIT_ENABLED', true),
    syncMode: process.env.AUTH_ENTRA_JIT_SYNC_MODE || 'create-only',
    defaultRole: process.env.AUTH_ENTRA_DEFAULT_ROLE || 'reader',
    defaultDomain: process.env.AUTH_ENTRA_DEFAULT_DOMAIN || 'Global'
  }
}

function getGroupMap() {
  const inline = process.env.AUTH_ENTRA_GROUP_MAP_JSON
  if (inline) {
    try {
      const parsed = JSON.parse(inline)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.groups && typeof parsed.groups === 'object') return parsed.groups
        if (parsed.example_groups && typeof parsed.example_groups === 'object') return parsed.example_groups
      }
      return parsed
    } catch {
      return {}
    }
  }

  const filePath = process.env.AUTH_ENTRA_MAPPING_FILE
  if (!filePath) return {}

  try {
    const absolute = path.isAbsolute(filePath) ? filePath : path.join(process.cwd(), filePath)
    const parsed = JSON.parse(fs.readFileSync(absolute, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.groups && typeof parsed.groups === 'object') return parsed.groups
      if (parsed.example_groups && typeof parsed.example_groups === 'object') return parsed.example_groups
    }
    return parsed
  } catch {
    return {}
  }
}

function resolveGrants(claims, cfg) {
  const mapping = getGroupMap()
  const groups = Array.isArray(claims.groups) ? claims.groups : []
  const hasOverage = !!(claims._claim_names && claims._claim_names.groups)

  debugLog('resolveGrants input', {
    issuer: claims.iss || '',
    sub: claims.sub || '',
    email: claims.preferred_username || claims.email || '',
    groups,
    groupCount: groups.length,
    hasOverage,
    strictMapping: cfg.strictMapping,
    requireGroups: cfg.requireGroups,
    jitEnabled: cfg.jitEnabled,
    syncMode: cfg.syncMode,
    mappingKeys: Object.keys(mapping)
  })

  if (hasOverage && cfg.strictMapping) {
    debugLog('resolveGrants rejected due to group overage')
    return { error: 'GROUP_OVERAGE', role: null, domain: null, functions: [] }
  }
  if (cfg.requireGroups && groups.length === 0 && cfg.strictMapping) {
    debugLog('resolveGrants rejected because groups are required but missing')
    return { error: 'GROUPS_REQUIRED', role: null, domain: null, functions: [] }
  }

  const matches = groups
    .filter(groupId => mapping[groupId])
    .map(groupId => ({ groupId, grants: mapping[groupId] }))

  debugLog('resolveGrants matches', {
    matchedGroups: matches.map(m => m.groupId),
    matchedRoles: matches.map(m => ({ groupId: m.groupId, role: m.grants.role, domain: m.grants.domain, functions: m.grants.functions }))
  })

  if (matches.length === 0) {
    if (cfg.strictMapping) {
      debugLog('resolveGrants rejected because no mapped group matched', {
        groups,
        mappingKeys: Object.keys(mapping)
      })
      return { error: 'NO_MAPPING', role: null, domain: null, functions: [] }
    }
    debugLog('resolveGrants fell back to default grants', {
      role: cfg.defaultRole,
      domain: cfg.defaultDomain
    })
    return { error: null, role: cfg.defaultRole, domain: cfg.defaultDomain, functions: [] }
  }

  const sorted = matches.sort((a, b) => {
    const rankA = ROLE_RANK[(a.grants.role || cfg.defaultRole).toLowerCase()] || 0
    const rankB = ROLE_RANK[(b.grants.role || cfg.defaultRole).toLowerCase()] || 0
    if (rankA !== rankB) return rankB - rankA
    return String(a.groupId).localeCompare(String(b.groupId))
  })

  const top = sorted[0]
  const role = top.grants.role || cfg.defaultRole
  const domain = top.grants.domain || cfg.defaultDomain
  const fnSet = new Set()
  for (const m of sorted) {
    for (const fn of (Array.isArray(m.grants.functions) ? m.grants.functions : [])) fnSet.add(fn)
  }
  const functions = [...fnSet]
  debugLog('resolveGrants selected grants', {
    selectedGroup: top.groupId,
    role,
    domain,
    functions,
    matchedGroups: sorted.map(m => m.groupId)
  })
  return { error: null, role, domain, functions }
}

function usernameFromClaims(claims) {
  const email = claims.preferred_username || claims.email || ''
  const local = String(email || 'sso.user').split('@')[0].toLowerCase()
  const cleaned = local
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/\.+/g, '.')
    .replace(/^\.|\.$/g, '')
    .slice(0, 40)
  return cleaned || 'sso.user'
}

async function getClaimsFromEntra(req, tx, cfg) {
  if (process.env.NODE_ENV === 'test' && process.env.AUTH_ENTRA_TEST_CLAIMS_JSON) {
    const claims = JSON.parse(process.env.AUTH_ENTRA_TEST_CLAIMS_JSON)
    debugLog('using test claims', {
      issuer: claims.iss || '',
      sub: claims.sub || '',
      email: claims.preferred_username || claims.email || '',
      groups: Array.isArray(claims.groups) ? claims.groups : []
    })
    return claims
  }

  const code = req.query.code
  const body = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: tx.codeVerifier
  })

  const tokenRes = await fetch(cfg.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  })

  if (!tokenRes.ok) {
    throw new Error(`TOKEN_EXCHANGE_FAILED:${tokenRes.status}`)
  }

  const tokenData = await tokenRes.json()
  if (!tokenData.id_token) throw new Error('MISSING_ID_TOKEN')

  const jwks = createRemoteJWKSet(new URL(cfg.jwksUri))
  const { payload } = await jwtVerify(tokenData.id_token, jwks, {
    issuer: cfg.issuer,
    audience: cfg.clientId,
    nonce: tx.nonce
  })
  debugLog('verified Entra token claims', {
    issuer: payload.iss || '',
    sub: payload.sub || '',
    email: payload.preferred_username || payload.email || '',
    groups: Array.isArray(payload.groups) ? payload.groups : [],
    hasOverage: !!(payload._claim_names && payload._claim_names.groups)
  })
  return payload
}

function buildAuthUrl(tx, cfg) {
  const query = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: 'code',
    redirect_uri: cfg.redirectUri,
    response_mode: 'query',
    scope: cfg.scope,
    state: tx.state,
    nonce: tx.nonce,
    code_challenge: tx.codeChallenge,
    code_challenge_method: 'S256'
  })
  return `${cfg.authorizeEndpoint}?${query.toString()}`
}

function createTransaction() {
  const state = randomBase64Url(24)
  const nonce = randomBase64Url(24)
  const codeVerifier = randomBase64Url(48)
  const codeChallenge = sha256base64url(codeVerifier)
  return {
    state,
    nonce,
    codeVerifier,
    codeChallenge,
    createdAt: Date.now()
  }
}

module.exports = {
  boolEnv,
  debugEnabled,
  debugLog,
  getConfig,
  createTransaction,
  packTx,
  unpackTx,
  readCookie,
  buildAuthUrl,
  getClaimsFromEntra,
  resolveGrants,
  usernameFromClaims
}
