# Entra SSO Troubleshooting Checklist

Quick diagnostic checklist for common Entra ID SSO issues.

## Pre-Deployment Checklist

- [ ] Entra app registered in Azure AD
- [ ] Client ID and Tenant ID recorded
- [ ] Client secret created and stored securely
- [ ] Redirect URI registered: `https://your-domain.com/auth/entra/callback`
- [ ] API permissions granted: openid, profile, email
- [ ] Token configuration: Groups claim enabled for ID token
- [ ] Group Object IDs extracted from Entra AD
- [ ] Group mappings defined in `data/entra-group-map.json`
- [ ] Environment variables set (see .env.example)
- [ ] HTTPS certificate valid (not self-signed for production)
- [ ] Application restarted after config changes

---

## Provider Discovery Not Working

**User sees only local login, no Microsoft button**

### Checklist:
- [ ] `AUTH_ENTRA_ENABLED=true` in .env
- [ ] Application restarted (`npm start` or `docker-compose restart`)
- [ ] Test provider endpoint:
  ```bash
  curl -s http://localhost:3000/auth/providers | jq .
  # Expected: {"local": true, "entra": true}
  ```
- [ ] Browser cache cleared (hard refresh: Cmd+Shift+R)
- [ ] Check browser console for JavaScript errors

### Fix:
```bash
# Verify config is loaded
grep AUTH_ENTRA_ENABLED .env
# Should return: AUTH_ENTRA_ENABLED=true

# Restart application
npm start
# or
docker-compose restart
```

---

## "fehlender Callback-Code" (Missing Callback Code)

**User clicks Microsoft button but login fails immediately**

Entra redirect to callback URL failed.

### Checklist:
- [ ] Redirect URI in Entra exactly matches deployed URL:
  - Registered: `https://your-domain.com/auth/entra/callback`
  - Deployed: Running on same domain/port?
- [ ] HTTPS enabled (Entra requires https, not http)
- [ ] DNS resolves correctly: `nslookup your-domain.com`
- [ ] Application accessible from external network
- [ ] Firewall not blocking Entra callbacks
- [ ] Check Azure AD app registration audit log

### Fix:
1. Verify deployed URL matches redirect URI:
   ```bash
   # On server
   curl -v https://your-domain.com/auth/entra/callback
   # Should return 404 or auth error, NOT connection refused
   ```

2. If URL changed, update Entra registration:
   - Azure Portal → App registrations → Your app
   - Authentication → Redirect URIs → Update URL
   - Re-test SSO flow

---

## "ungültiger Login-Status" (Invalid Login State)

**State/nonce mismatch or transaction expired**

### Checklist:
- [ ] User's cookies enabled in browser
- [ ] Time on server and user's computer synchronized
  ```bash
  # On server: check time
  date
  # On client: System Preferences → Date & Time → "Set time automatically"
  ```
- [ ] Did user take >10 minutes between clicking button and entering password?
  - If yes: transaction cookie expired, user should try again

### Fix:
- Have user clear browser cookies: Settings → Privacy → Clear cookies for this domain
- Try SSO login again

---

## "keine passende Berechtigungszuordnung gefunden" (No Matching Permission Mapping)

**User is in Entra AD but has no role after SSO login**

User's Entra group(s) not in `data/entra-group-map.json`.

### Checklist:
- [ ] Get user's group membership:
  ```bash
  az ad user list --filter "mail eq 'user@company.com'" --query "[].displayName"
  az ad user get-member-groups --id <user-object-id> --security-enabled-only
  ```

- [ ] Check each group's Object ID:
  ```bash
  az ad group list --output table
  # Find user's groups and note their Object IDs
  ```

- [ ] Verify group IDs are in mapping file:
  ```bash
  cat data/entra-group-map.json | jq 'keys'
  # Should include user's group IDs
  ```

### Fix:
1. Add user's group to mapping:
   ```json
   {
     "user-group-object-id-here": {
       "role": "editor",
       "domain": "IT",
       "functions": ["ciso"]
     }
   }
   ```

2. Restart application (or mapping reloads on next user login)

3. User must log out and log back in for new mapping to apply

---

## "E-Mail-Claim fehlt im Token" (Email Claim Missing)

**User's Entra profile has no email address**

### Checklist:
- [ ] Check user's Entra profile in Azure AD:
  - Azure Portal → Users → Select user
  - Verify "Mail" field is populated
  - Verify "User principal name" is valid

### Fix:
1. Admin adds email to user's profile in Entra AD
2. User signs out and signs back in

---

## User Created but With Wrong Role/Domain

**User logged in successfully but has unexpected permissions**

### Checklist:
- [ ] Check user's Entra group membership:
  ```bash
  az ad user get-member-groups --id <user-object-id>
  ```

- [ ] Check group mapping rules:
  ```bash
  cat data/entra-group-map.json
  ```

- [ ] Check if user belongs to multiple mapped groups (conflict resolution):
  - Highest role rank wins
  - Example: User in both "Readers" (role: reader) and "Editors" (role: editor)
  - Result: role = "editor" (higher rank)

- [ ] Check sync mode:
  ```bash
  grep AUTH_ENTRA_JIT_SYNC_MODE .env
  # create-only: User role set once, never updated
  # create-and-update: User role updated every login
  ```

### Fix:
If `AUTH_ENTRA_JIT_SYNC_MODE=create-only`:
- Admin must manually update user role in Admin console
- Or delete user and let them re-register via SSO

If `AUTH_ENTRA_JIT_SYNC_MODE=create-and-update`:
- Adjust group mapping in `data/entra-group-map.json`
- User's role updates on next login

---

## Entra Down or Network Unreachable

**Can users still log in if Entra ID is down?**

### Current behavior:
- SSO login fails with network error
- Local login still works (if `AUTH_LOCAL_ENABLED=true`)

### Checklist if no one can log in:
- [ ] Local login works?
  - Yes → Entra is down, users use local login as fallback
  - No → Check application is running and network accessible
  ```bash
  curl -v http://localhost:3000/ui/login.html
  ```

### Fallback options:
1. Set `AUTH_LOCAL_ENABLED=true` and keep break-glass local admin account
2. Disable Entra temporarily:
   ```bash
   export AUTH_ENTRA_ENABLED=false
   npm start
   ```

---

## Performance / Slow SSO Logins

**SSO flow takes >10 seconds**

### Checklist:
- [ ] Network latency to Entra (from server):
  ```bash
  ping login.microsoftonline.com
  # Should be <100ms
  ```

- [ ] Check application logs for errors:
  ```bash
  # During SSO login, check for slow requests
  ```

- [ ] Group mapping file very large (>10,000 groups)?
  - Shouldn't matter (O(1) lookup), but check file size:
  ```bash
  wc -l data/entra-group-map.json
  ```

### Fix:
- If network is slow, consider moving ISMS Builder closer to Entra or on same cloud
- Typical SSO flow: ~500ms (user perceives ~2-3s with redirects)

---

## Client Secret Expired

**All SSO logins start failing after several months**

### Checklist:
- [ ] Check client secret expiration in Azure AD:
  - Azure Portal → App registrations → Your app
  - Certificates & secrets → Expiration date passed?

### Fix:
1. Create new client secret in Azure AD
2. Update `.env`:
   ```bash
   AUTH_ENTRA_CLIENT_SECRET=<new-secret>
   ```
3. Restart application:
   ```bash
   npm start
   ```
4. Delete old expired secret in Azure

---

## Group Mapping File Syntax Error

**Application starts but group mapping fails**

### Checklist:
- [ ] Validate JSON syntax:
  ```bash
  jq empty data/entra-group-map.json
  # If valid, no output. If error, shows syntax problem
  ```

- [ ] Check group IDs are strings:
  ```json
  {
    "11111111-1111-1111-1111-111111111111": { ... }  // ✅ OK
    11111111-1111-1111-1111-111111111111: { ... }    // ❌ INVALID (missing quotes)
  }
  ```

### Fix:
1. Fix JSON syntax
2. Restart application

---

## Testing SSO Without Entra

**For development/testing without Azure AD**

Use test claims injection:

```bash
export AUTH_ENTRA_TEST_CLAIMS_JSON='{
  "sub": "test-user-123",
  "iss": "https://login.microsoftonline.com/your-tenant/v2.0",
  "email": "test@company.com",
  "preferred_username": "test@company.com",
  "name": "Test User",
  "groups": ["11111111-1111-1111-1111-111111111111"]
}'
npm start
```

Then visit http://localhost:3000/ui/login.html and click Microsoft button. Callback will use test claims instead of Entra.

---

## Still Stuck?

1. Check application logs:
   ```bash
   tail -f server.log
   # or docker logs if using container
   ```

2. Check browser console:
   - F12 → Console tab → Look for errors

3. Enable debug logging:
   ```bash
   export DEBUG=entra:*
   npm start
   ```

4. Contact support with:
   - Exact error message
   - Application logs (errors only)
   - Steps to reproduce
   - Entra app registration name (not secret)
