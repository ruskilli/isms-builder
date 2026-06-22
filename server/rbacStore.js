// © 2026 Claude Hecker — ISMS Builder V 1.29 — AGPL-3.0
// Simple JSON-file based store for per-user section permissions (RBAC admin)
const fs = require('fs')
const path = require('path')
const bcrypt = require('bcryptjs')

const DB_ROOT = process.env.DATA_DIR || path.join(__dirname, '../data')
const DB_FILE = path.join(DB_ROOT, 'rbac_users.json')

const BCRYPT_ROUNDS = 12

function ensureDir() {
  if (!fs.existsSync(DB_ROOT)) fs.mkdirSync(DB_ROOT, { recursive: true })
}

function createSeed() {
  // Default-Passwörter werden gehasht gespeichert.
  // WICHTIG: Diese Passwörter müssen nach dem ersten Start geändert werden!
  return {
    admin: {
      username: 'admin',
      email: 'admin@example.com',
      domain: 'Global',
      role: 'admin',
      functions: ['ciso', 'dso'],
      passwordHash: bcrypt.hashSync('adminpass', BCRYPT_ROUNDS),
      totpSecret: '',
      sections: ['Guidance','Risk','Admin','Legal','Incident','Privacy','Training','Reports','Settings']
    },
    alice: {
      username: 'alice',
      email: 'alice@it.example',
      domain: 'IT',
      role: 'dept_head',
      functions: [],
      passwordHash: bcrypt.hashSync('alicepass', BCRYPT_ROUNDS),
      totpSecret: '',
      sections: ['Guidance','Risk']
    },
    bob: {
      username: 'bob',
      email: 'bob@hr.example',
      domain: 'HR',
      role: 'reader',
      functions: [],
      passwordHash: bcrypt.hashSync('bobpass', BCRYPT_ROUNDS),
      totpSecret: '',
      sections: []
    }
  }
}

function loadUsers() {
  ensureDir()
  if (!fs.existsSync(DB_FILE)) {
    const seed = createSeed()
    fs.writeFileSync(DB_FILE, JSON.stringify(seed, null, 2))
    return seed
  }
  const raw = fs.readFileSync(DB_FILE, 'utf8')
  try { return JSON.parse(raw) } catch { return {} }
}

function saveUsers(data) {
  ensureDir()
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2))
}

let USERS = loadUsers()

// Passwort eines Benutzers prüfen (async, bcrypt)
async function verifyPassword(username, plaintext) {
  const u = USERS[username]
  if (!u || !u.passwordHash) return false
  return bcrypt.compare(plaintext, u.passwordHash)
}

// Passwort-Hash setzen (z.B. nach Passwortänderung)
async function setPasswordHash(username, plaintext) {
  const hash = await bcrypt.hash(plaintext, BCRYPT_ROUNDS)
  if (!USERS[username]) return false
  USERS[username].passwordHash = hash
  saveUsers(USERS)
  return true
}

function getUserSections(username) {
  return (USERS[username] && USERS[username].sections) || []
}

function setUserSections(username, sections) {
  const u = USERS[username] || { username, domain: 'Global', role: 'reader' }
  const updated = { ...u, username, sections }
  USERS[username] = updated
  saveUsers(USERS)
  return { username, sections, domain: updated.domain, role: updated.role }
}

function getAllUsers() {
  // passwordHash wird NICHT nach außen gegeben
  return Object.values(USERS).map(u => ({
    username: u.username,
    email: u.email,
    displayName: u.displayName || '',
    sections: u.sections || [],
    domain: u.domain,
    role: u.role,
    functions: u.functions || []
  }))
}

function getUserByUsername(username) {
  return USERS[username] || null
}

function getUsernameByEmail(email) {
  if (!email) return null
  const found = Object.values(USERS).find(
    u => (u.email || '').toLowerCase() === String(email).toLowerCase()
  )
  return found ? found.username : null
}

function getUsernameByExternalId(externalIssuer, externalId) {
  if (!externalIssuer || !externalId) return null
  const found = Object.values(USERS).find(
    u => u.externalIssuer === externalIssuer && u.externalId === externalId
  )
  return found ? found.username : null
}

function buildFallbackUsername(email) {
  const local = String(email || 'sso.user').split('@')[0].toLowerCase()
  const cleaned = local
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/\.+/g, '.')
    .replace(/^\.|\.$/g, '')
    .slice(0, 40)
  return cleaned || 'sso.user'
}

function ensureUniqueUsername(base) {
  if (!USERS[base]) return base
  for (let i = 2; i < 10000; i++) {
    const candidate = `${base}.${i}`
    if (!USERS[candidate]) return candidate
  }
  return `${base}.${Date.now()}`
}

async function upsertExternalUser({ username, email, domain, role, functions, externalIssuer, externalId, displayName }) {
  const syncMode = process.env.AUTH_ENTRA_JIT_SYNC_MODE || 'create-only'
  let targetUsername = username
  if (!targetUsername) {
    targetUsername = getUsernameByExternalId(externalIssuer, externalId)
      || getUsernameByEmail(email)
      || ensureUniqueUsername(buildFallbackUsername(email))
  }

  const existing = USERS[targetUsername]
  if (!existing) {
    // New user: always create with SSO details
    const randomPassword = `${Math.random().toString(36).slice(2)}${Date.now()}`
    const passwordHash = await bcrypt.hash(randomPassword, BCRYPT_ROUNDS)
    USERS[targetUsername] = {
      username: targetUsername,
      email: email || '',
      displayName: displayName || '',
      domain: domain || 'Global',
      role: role || 'reader',
      functions: Array.isArray(functions) ? functions : [],
      passwordHash,
      totpSecret: '',
      sections: [],
      authSource: 'entra',
      externalIssuer: externalIssuer || '',
      externalId: externalId || '',
      lastSsoLoginAt: new Date().toISOString()
    }
    saveUsers(USERS)
    return getAllUsers().find(u => u.username === targetUsername)
  }

  // Existing user: respect sync mode
  existing.lastSsoLoginAt = new Date().toISOString()
  existing.email = email || existing.email || ''
  existing.displayName = displayName || existing.displayName || ''
  existing.authSource = 'entra'
  existing.externalIssuer = externalIssuer || existing.externalIssuer || ''
  existing.externalId = externalId || existing.externalId || ''

  if (syncMode === 'create-and-update') {
    // Update role, domain, functions from Entra on every login
    existing.domain = domain || existing.domain || 'Global'
    existing.role = role || existing.role || 'reader'
    existing.functions = Array.isArray(functions) ? functions : (existing.functions || [])
  }
  // If 'create-only': don't update role/domain/functions (admin edits persist)

  saveUsers(USERS)
  return getAllUsers().find(u => u.username === targetUsername)
}

// Secret speichern (unverified) — wird von 2faSetup.js aufgerufen
function setUserTotpSecret(username, secret) {
  if (!USERS[username]) return null
  USERS[username].totpSecret = secret
  // Secret leeren → auch verified-Flag zurücksetzen
  if (!secret) USERS[username].totpVerified = false
  saveUsers(USERS)
  return { username, totpSecret: secret }
}

// 2FA als verifiziert markieren — erst nach erfolgreichem Code-Check
function confirmTotpVerified(username) {
  if (!USERS[username]) return false
  USERS[username].totpVerified = true
  saveUsers(USERS)
  return true
}

async function createUser({ username, email, domain, role, functions, password }) {
  if (USERS[username]) throw new Error('User already exists')
  const passwordHash = await bcrypt.hash(password || 'changeme', BCRYPT_ROUNDS)
  USERS[username] = {
    username, email: email || '', domain: domain || 'Global',
    role: role || 'reader', functions: Array.isArray(functions) ? functions : [],
    passwordHash, totpSecret: '', sections: []
  }
  saveUsers(USERS)
  return getAllUsers().find(u => u.username === username)
}

async function updateUser(username, { email, domain, role, functions, password }) {
  const u = USERS[username]
  if (!u) return null
  if (email     !== undefined) u.email     = email
  if (domain    !== undefined) u.domain    = domain
  if (role      !== undefined) u.role      = role
  if (functions !== undefined) u.functions = Array.isArray(functions) ? functions : []
  if (password) u.passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS)
  saveUsers(USERS)
  return getAllUsers().find(uu => uu.username === username)
}

// Alle Benutzer mit einer bestimmten Funktion finden
function getUsersByFunction(fn) {
  return Object.values(USERS)
    .filter(u => Array.isArray(u.functions) && u.functions.includes(fn))
    .map(u => ({ username: u.username, email: u.email, role: u.role, functions: u.functions || [] }))
}

function deleteUser(username) {
  if (!USERS[username]) return false
  delete USERS[username]
  saveUsers(USERS)
  return true
}

module.exports = {
  init: () => { USERS = loadUsers() },
  verifyPassword,
  setPasswordHash,
  getUserSections,
  setUserSections,
  getAllUsers,
  getUserByUsername,
  getUsernameByEmail,
  getUsernameByExternalId,
  getUsersByFunction,
  setUserTotpSecret,
  confirmTotpVerified,
  createUser,
  updateUser,
  deleteUser,
  upsertExternalUser
}
