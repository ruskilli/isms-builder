# Entra SSO Operations Guide

Quick reference for day-to-day management of Entra ID SSO.

## Quick Commands

### Check if SSO is enabled

```bash
curl -s http://localhost:3000/auth/providers | jq .
# Output: {"local": true, "entra": true}
```

### View recent SSO logins

**Method 1:** Check user records for `lastSsoLoginAt` timestamp:
```bash
grep -A2 "lastSsoLoginAt" data/rbac_users.json | head -20
```

**Method 2:** Audit log ([data/audit-log.json](../data/audit-log.json)) currently tracks create/update/delete/export/settings but NOT login events. Login history is only stored per-user in `rbac_users.json`.

For complete SSO session tracking, consider:
- Query `lastSsoLoginAt` field directly in RBAC store
- Add login event logging to audit trail (not yet implemented)
- Monitor server logs with `AUTH_ENTRA_DEBUG=true` for real-time callback details

### Test SSO callback (development)

```bash
export AUTH_ENTRA_TEST_CLAIMS_JSON='{
  "sub": "test-123",
  "iss": "https://login.microsoftonline.com/your-tenant/v2.0",
  "email": "user@company.com",
  "preferred_username": "user@company.com",
  "name": "Test User",
  "groups": ["<your-group-id>"]
}'
npm start
# Navigate to http://localhost:3000/ui/login.html and click Microsoft button
```

### Update group mappings (no restart needed after next request)

1. Edit `data/entra-group-map.json`
2. Changes take effect on user's next login
3. For immediate effect: restart ISMS Builder

### Add new group mapping

1. Get group Object ID from Entra AD
2. Add to `data/entra-group-map.json`:
   ```json
   "new-group-id-here": {
     "role": "editor",
     "domain": "IT",
     "functions": ["ciso"]
   }
   ```
3. Users in this group will have new role on next login

### Revoke group access

1. Remove or comment out the group in `data/entra-group-map.json`
2. Users lose access on next login

### Override user's SSO identity (admin break-glass)

1. Set user's role manually via Admin → Users
2. Edit user and change role
3. On next SSO login, role will revert to mapped group role (if sync mode = create-and-update)
4. To permanently override: set `AUTH_ENTRA_JIT_SYNC_MODE=create-only`

## Common Scenarios

### A user can't log in via SSO

1. Check if local login still works (if enabled)
2. Verify user is in a mapped Entra group:
   ```bash
   az ad group member list --group "your-group-name" --query "[?displayName=='username']"
   ```
3. Check Azure AD sign-in logs for Entra-side errors

### A user has wrong permissions after SSO login

1. Verify their Entra group membership
2. Check group mapping in `data/entra-group-map.json`
3. If mapping correct but permission wrong: user must log out and log back in
4. Check if sync mode is `create-and-update` (updates permissions each login)

### Rotate client secret safely

1. In Azure AD app registration, create a new secret
2. Update `AUTH_ENTRA_CLIENT_SECRET` in .env
3. Restart application
4. Old secret continues to work until deleted (grace period)
5. After verification, delete old secret in Azure

### Migrate existing local user to SSO

1. New SSO user signs in first time
2. JIT creates account with auto-generated username
3. Manually rename/link accounts if needed (contact admin)
4. Typical flow: SSO identity takes precedence on next login

### Disable SSO emergency fallback

If Entra ID is down or misconfigured:

```bash
export AUTH_ENTRA_ENABLED=false
npm restart
# Users can only use local login
```

## Role Change Propagation

**When sync mode = `create-and-update`**
- User changes Entra group → new role on next login (~1 minute)

**When sync mode = `create-only`**
- User changes Entra group → old role persists until admin updates manually

## Security Checks

- [ ] Client secret stored in secure vault (e.g., Azure Key Vault, HashiCorp Vault)
- [ ] Group mappings reviewed quarterly
- [ ] Rotation of client secret every 6-12 months
- [ ] Break-glass local admin account exists with strong password

## Monitoring Alerts

Set up alerts for:
- Users gaining elevated roles (auditor, contentowner, admin)
- Group mapping changes (via config monitoring)
- Client secret expiration (set calendar reminder)

## Performance Considerations

- OIDC flow: ~500ms (user perceives ~2-3 seconds with redirects)
- JIT provisioning: ~50ms per new user
- Group mapping resolution: <1ms
- Token caching: 8 hours (JWT_EXPIRES_IN)

No special scaling needed for typical deployments (<1000 users).
