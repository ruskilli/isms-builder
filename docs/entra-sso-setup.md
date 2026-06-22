# Entra ID SSO Setup Guide

This guide walks you through setting up Microsoft Entra ID single sign-on (SSO) with just-in-time (JIT) provisioning for ISMS Builder.

## Prerequisites

- Azure AD tenant with administrative access
- ISMS Builder instance running on a stable domain with HTTPS
- Group Object IDs from your Azure AD for role mapping

## Step 1: Register Application in Entra ID

1. Sign in to [Azure Portal](https://portal.azure.com)
2. Navigate to **Azure Active Directory** → **App registrations** → **New registration**
3. Fill in the details:
   - **Name:** `ISMS Builder SSO`
   - **Supported account types:** Choose based on your needs:
     - Single tenant: `Accounts in this organizational directory only`
     - Multi-tenant: `Accounts in any organizational directory`
   - **Redirect URI:** Select `Web` and enter your callback URL:
     ```
     https://your-domain.com/auth/entra/callback
     ```
     For local development: `http://localhost:3000/auth/entra/callback`

4. Click **Register**

5. From the app registration page, note these values:
   - **Application (client) ID** → `AUTH_ENTRA_CLIENT_ID`
   - **Directory (tenant) ID** → `AUTH_ENTRA_TENANT_ID`

## Step 2: Create Client Secret

1. In your app registration, go to **Certificates & secrets**
2. Under **Client secrets**, click **New client secret**
3. Set expiration (e.g., 24 months)
4. Click **Add**
5. **Copy the secret value immediately** → `AUTH_ENTRA_CLIENT_SECRET`
   (You cannot see it again after leaving this page)

## Step 3: Configure API Permissions

1. In your app registration, go to **API permissions**
2. Click **Add a permission**
3. Select **Microsoft Graph** → **Delegated permissions**
4. Search for and add these permissions:
   - `openid`
   - `profile`
   - `email`

5. Click **Grant admin consent for [Your Organization]**

## Step 4: Configure Token Claims

To include group membership in ID tokens, configure token claims:

1. In your app registration, go to **Token configuration**
2. Click **Add groups claim**
3. Select:
   - **Token type:** `ID`
   - **Group types to include:** `Security groups`
   - **ID:** `sAMAccountName` (or `mailNickname` if preferred)
4. Click **Add**

This ensures the `groups` claim in ID tokens contains group Object IDs.

**Note on Group Overage:**
- If a user belongs to more than ~200 groups, Azure AD omits groups from the token and includes `_claim_names`/`_claim_sources` instead
- ISMS Builder rejects overage scenarios in strict mapping mode (default)
- For setups with many groups per user, consider filtering assigned groups in Azure AD app assignment

## Step 5: Find Group Object IDs

### Method 1: Azure Portal

1. In **Azure Active Directory** → **Groups**
2. For each group you want to map:
   - Click the group name
   - Copy the **Object ID** (not Group ID)
   - Example: `11111111-1111-1111-1111-111111111111`

### Method 2: Azure CLI

```bash
az ad group list --output table

# Shows all groups with their Object IDs
# Look for the ones you want to assign ISMS Builder roles
```

### Method 3: PowerShell

```powershell
Get-AzADGroup -DisplayName "*Your Group Name*" | Select-Object Id, DisplayName
```

## Step 6: Create Group Mapping Configuration

Create a mapping file `data/entra-group-map.json`:

```json
{
  "11111111-1111-1111-1111-111111111111": {
    "role": "editor",
    "domain": "IT",
    "functions": ["ciso"]
  },
  "22222222-2222-2222-2222-222222222222": {
    "role": "reader",
    "domain": "Global",
    "functions": []
  },
  "33333333-3333-3333-3333-333333333333": {
    "role": "contentowner",
    "domain": "Legal",
    "functions": ["dso"]
  }
}
```

**Mapping fields:**
- `role`: One of `reader`, `revision`, `editor`, `dept_head`, `qmb`, `contentowner`, `auditor`, `admin`
- `domain`: Corporate entity/organizational unit name
- `functions`: Array of role-specific functions (e.g., `["ciso"]`, `["dso"]`, etc.)

**Multi-group resolution (when user belongs to multiple mapped groups):**

When a user is in multiple Entra groups that are all mapped:

1. **Role selection:** Highest role rank wins based on the role hierarchy table below
   - Example: If user is in groups mapping to both `reader` (rank 1) and `admin` (rank 4), they get `admin`
2. **Domain:** First matched group determines domain (can be explicit priority later)
3. **Functions:** Merged from all matched groups and de-duplicated
   - Example: If user is in groups mapping to `{functions: ["ciso"]}` and `{functions: ["dso"]}`, they get `["ciso", "dso"]`

**Examples:**
- User in group mapping to `editor` + group mapping to `admin` → Gets `admin` (rank 4 > rank 2)
- User in two groups both mapping to `editor` → Gets `editor` with all functions from both groups merged
- User in group mapping to `reader` + group mapping to `contentowner` → Gets `contentowner` (rank 3 > rank 1)

## Step 7: Configure Environment Variables

Add to your `.env` file:

```bash
# Enable Entra SSO (hybrid with local login)
AUTH_LOCAL_ENABLED=true
AUTH_ENTRA_ENABLED=true

# Entra ID OIDC Configuration
AUTH_ENTRA_CLIENT_ID=<your-client-id>
AUTH_ENTRA_CLIENT_SECRET=<your-client-secret>
AUTH_ENTRA_TENANT_ID=<your-tenant-id>
AUTH_ENTRA_REDIRECT_URI=https://your-domain.com/auth/entra/callback

# OIDC Scopes
AUTH_ENTRA_SCOPE=openid profile email

# JIT Provisioning
AUTH_ENTRA_JIT_ENABLED=true
AUTH_ENTRA_JIT_SYNC_MODE=create-and-update  # Options: create-only, create-and-update

# Group Mapping (choose one method)
# Option A: File-based (recommended for production)
AUTH_ENTRA_MAPPING_FILE=data/entra-group-map.json

# Option B: Environment variable (for simple deployments)
# AUTH_ENTRA_GROUP_MAP_JSON={"<group-id>":{"role":"editor",...}}

# Security
AUTH_ENTRA_STRICT_MAPPING=true        # true: deny login if no group mapping matches
AUTH_ENTRA_REQUIRE_GROUPS=false       # true: require groups claim in token
AUTH_ENTRA_DEFAULT_ROLE=reader        # Fallback role if permissive mode + no mapping
AUTH_ENTRA_DEFAULT_DOMAIN=Global      # Fallback domain if permissive mode + no mapping

# Debugging
AUTH_ENTRA_DEBUG=false                # Enable detailed Entra callback logging
```

## Step 8: Enable Debug Logging (Optional but Recommended)

Debug logging helps troubleshoot group mapping and provisioning issues:

### Enable Debug Logging

```bash
export AUTH_ENTRA_DEBUG=true
npm start
```

When enabled, the server logs detailed information about each SSO callback:

```
[DEBUG] Entra callback - Starting OIDC callback validation
[DEBUG] Entra callback - State validation: OK
[DEBUG] Entra callback - Token exchange: OK
[DEBUG] Entra callback - User email: john.smith@company.com
[DEBUG] Entra callback - Groups in token: 19
[DEBUG] Entra callback - Mapped groups from config: 2
[DEBUG] Entra callback - Resolving grants...
[DEBUG] Entra callback - Matched groups: ["652db330-99e7-4f68-8ddf-9e1473accd12", "b5c1e5d5-ec36-43b8-8928-105e5566b382"]
[DEBUG] Entra callback - Selected role: admin (from highest-rank group)
[DEBUG] Entra callback - JIT provisioning user: jsmith
[DEBUG] Entra callback - User provisioned successfully
```

### Debug Log Output Reference

| Log Line | What It Means | Action If Problem |
|----------|---------------|-------------------|
| `State validation: OK` | CSRF protection verified | Check time sync if fails |
| `Token exchange: OK` | Successfully traded code for token | Check credentials if fails |
| `Groups in token: N` | Count of all groups in Entra token | Normal even if high |
| `Mapped groups from config: N` | Count of mapped groups in your config file | Should match entra-group-map.json |
| `Matched groups: [...]` | Groups user is in that have mappings | Empty = "no matching permission" error |
| `Selected role: admin` | Final role after multi-group resolution | Check role hierarchy if unexpected |
| `User provisioned successfully` | JIT user created/updated | Check audit log if fails |

### Common Debug Scenarios

**User gets "no matching permission mapping found" error:**
```
[DEBUG] Entra callback - Groups in token: 19
[DEBUG] Entra callback - Mapped groups from config: 2
[DEBUG] Entra callback - Matched groups: []
```
→ User is in 19 Entra groups but none of the 2 in your mapping file. Add user's group to `entra-group-map.json`.

**User gets unexpected role:**
```
[DEBUG] Entra callback - Matched groups: ["652db330-99e7-4f68-8ddf-9e1473accd12", "b5c1e5d5-ec36-43b8-8928-105e5566b382"]
[DEBUG] Entra callback - Selected role: admin
```
→ Multi-group resolution is working. User is in multiple groups; highest rank (admin) is selected. Check role hierarchy table to understand why.

**displayName not showing:**
```
[DEBUG] Entra callback - User email: john.smith@company.com
[DEBUG] Entra callback - User displayName: null
```
→ Entra token missing `name` claim. Check token configuration in Step 4 includes `profile` scope.

## Step 9-OLD: Test SSO Flow

### Local Testing

1. Start the application:
   ```bash
   npm start
   ```

2. Navigate to `http://localhost:3000/ui/login.html`

3. Verify the login page shows both:
   - Local login form
   - "Anmelden mit Microsoft" button

4. Click the Microsoft button and authenticate with your Entra ID account

5. Expected flow:
   - Redirects to Entra login
   - After successful authentication, redirects back to callback
   - User is created/updated in ISMS Builder
   - You are logged in with appropriate permissions

### Troubleshooting Login Failures

**Error: "SSO login fehlgeschlagen: fehlender Callback-Code" (Missing callback code)**
- Entra failed to redirect with authorization code
- Check: Redirect URI registered in app matches exactly (including trailing slash)
- Check: Application credentials are correct
- Check: Clock on server is synchronized (OIDC is time-sensitive)

**Error: "SSO login fehlgeschlagen: ungültiger Login-Status" (Invalid login state)**
- State/nonce mismatch or transaction expired
- Try again (transaction expires after 10 minutes)
- Clear browser cookies if problem persists

**Error: "You are not yet assigned to a permission. Please contact your IT team or administrator."**
- Your user is not in any mapped Entra group (strict mapping mode)
- Solution:
  1. Enable `AUTH_ENTRA_DEBUG=true` and check debug logs for "Matched groups: []"
  2. Find your user's Entra group Object IDs (use Azure Portal or Azure CLI)
  3. Add the group to `entra-group-map.json` with appropriate role mapping:
     ```json
     {
       "your-group-object-id": {
         "role": "editor",
         "domain": "Global",
         "functions": []
       }
     }
     ```
  4. Restart application: `npm restart`
  5. User must sign out and sign in again

**Error: "SSO login fehlgeschlagen: E-Mail-Claim fehlt im Token" (Missing email claim)**
- User's Entra profile missing email
- Fix: Ensure user has email address in Entra AD profile
- Check: Email scope included in `AUTH_ENTRA_SCOPE` in `.env`

**Group overage error or "too many groups":**
- If user is in 200+ Entra groups, Entra may omit groups from token ("group overage")
- Symptoms: User gets "no matching permission mapping found" even after adding group
- Solution:
  - Check debug logs for `_claim_names` or `_claim_sources` in token (indicates overage)
  - Use Azure AD app settings to restrict which groups are included in SSO app
  - Or assign only needed groups to ISMS Builder app in Azure AD

### Manual Testing with Test Claims

For development, you can inject test claims without Entra:

```bash
export AUTH_ENTRA_TEST_CLAIMS_JSON='{
  "sub": "test-user-123",
  "iss": "https://login.microsoftonline.com/your-tenant/v2.0",
  "email": "test.user@company.com",
  "preferred_username": "test.user@company.com",
  "name": "Test User",
  "groups": ["11111111-1111-1111-1111-111111111111"]
}'
npm start
```

Then callback will use these claims instead of querying Entra.

## Step 9: Verify JIT Provisioning

1. After first SSO login, verify the user was created:
   - Admin console: **Users** tab
   - Check that user has correct `role`, `domain`, `functions`
   - User's full name (displayName) should appear in the top-right corner after login
   - Verify data in [data/rbac_users.json](../data/rbac_users.json): `authSource` shows `"entra"`, `displayName` matches Entra profile

2. Test permission inheritance:
   - Log in as SSO user
   - Verify you can only access sections allowed by your role
   - Log out, log in as local user with different role
   - Verify permission scopes are separate

### displayName Provisioning

When a user logs in via Entra SSO:
- The user's `name` claim from the Entra ID token is stored as `displayName` in ISMS Builder
- This name appears in the top-right user menu (instead of username)
- Is included in audit logs and user administration UI
- Persists across login sessions in localStorage

If `displayName` is not appearing:
- Ensure user's Entra profile has a full name configured
- Check that `openid profile` scopes are included in `AUTH_ENTRA_SCOPE`
- Enable debug logging to verify `name` claim is in token (see Debug Logging section below)

## Step 10: Monitor and Troubleshoot Active Sessions

### Checking Active User Sessions

In Admin Console → **Users** tab, you can view:
- `username`: User's login name
- `email`: User's email address
- `role`: Their assigned role from SSO group mapping
- `domain`: Their organizational unit
- `functions`: Assigned functions (ciso, dso, etc.)

For SSO login history details (authSource, lastSsoLoginAt), check [data/rbac_users.json](../data/rbac_users.json) directly.

### Checking Login Audit Trail

Admin Console → **Audit Log** → Filter by:
- `action: "login"`
- `authSource: "entra"`

Shows which Entra users logged in and when.

### Checking Provisioning Issues

If user login fails at provisioning step (rare):
- Enable `AUTH_ENTRA_DEBUG=true`
- Check server logs for `[DEBUG] JIT provisioning...` messages
- Verify user record was created in Admin Console → Users
- Check audit log for provisioning error details

## Step 11: Manage Group Mappings

### Update Existing Mappings

Edit `data/entra-group-map.json` and restart:

```bash
npm restart
```

Changes take effect on next user login.

### Add New Group

1. Find the new group's Object ID in Entra
2. Add entry to `entra-group-map.json`
3. Users in that group will get new role/functions on next login (if sync mode = create-and-update)

### Revoke Permissions

Remove or modify group entry in mapping file and restart. Users lose access on next login.

## Step 11: Production Deployment Checklist

- [ ] Use HTTPS for callback redirect URI
- [ ] Store `AUTH_ENTRA_CLIENT_SECRET` in secure vault (not in git)
- [ ] Set `AUTH_ENTRA_STRICT_MAPPING=true` for security
- [ ] Test group mapping thoroughly before rollout
- [ ] Keep `AUTH_LOCAL_ENABLED=true` as break-glass (or disable after stabilization)
- [ ] Monitor login failures in audit log
- [ ] Have a process to update group mappings when organization changes
- [ ] Rotate client secret periodically (6-12 months)
- [ ] Document your group-to-role mapping for your organization

## Role Hierarchy Reference

ISMS Builder roles ordered by privilege:

1. **reader** (rank 1) — Read-only access to all modules
2. **revision** (rank 1) — Internal reviewer, read-only
3. **editor** (rank 2) — Create/edit templates, SoA, training
4. **dept_head** (rank 2) — Department-level editor permissions
5. **qmb** (rank 2) — Quality management permissions
6. **contentowner** (rank 3) — Approve templates, manage GDPR, settings
7. **auditor** (rank 3) — Risk auditor, manage compliance
8. **admin** (rank 4) — Full system access

When users belong to multiple mapped groups, the highest role rank is assigned.

## Optional Functions

Assign these as needed in group mappings:

- `ciso` — Chief Information Security Officer
- `dso` — Data Security Officer / Data Protection Officer
- `itaudit` — IT Auditor

## Troubleshooting & FAQ

### Q: Can I use group display names instead of Object IDs?

A: Not recommended. Display names can change, but Object IDs are stable identifiers. Use Object IDs.

### Q: What happens if a user is removed from all mapped groups?

A: On next login, user's role reverts to `AUTH_ENTRA_DEFAULT_ROLE`. They lose elevated permissions.

### Q: Can I use this with multiple Entra tenants?

A: Yes. Register a separate app per tenant and deploy separate instances, or use multi-tenant mode (see Step 1).

### Q: Does ISMS Builder auto-create users?

A: Yes, with JIT enabled. First SSO login creates local user with mapped role/domain. Subsequent logins update mappings if sync mode = create-and-update.

### Q: Can I disable local login?

A: Yes, set `AUTH_LOCAL_ENABLED=false`. Only SSO users can log in. Keep one local admin account as break-glass.

### Q: How do I audit who logged in via SSO?

A: Check Audit Log (Admin → Audit Log). Entries show `authSource: "entra"` and `lastSsoLoginAt` timestamp.

## Support

For issues, check:
1. Application event logs in Azure Portal → Your App Registration → Audit logs
2. ISMS Builder audit log for provisioning errors
3. Browser console for network errors
4. Server logs for detailed error messages

Contact your Azure AD administrator if Entra-side issues occur.
