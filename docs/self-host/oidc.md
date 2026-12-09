# Single sign-on with OpenID Connect (OIDC)

The self-hosted redcolumn server supports any standards-compliant OpenID Connect 1.0 provider using the Authorization Code flow with PKCE (`S256`).

When `OIDC_ISSUER` and `OIDC_CLIENT_ID` are unset, single sign-on is disabled and local email/password sign-in works unchanged.

## Redirect URI

Register the following callback URL with your identity provider (replace `review.northbridge.example` with your `REDCOLUMN_DOMAIN`):

```text
https://review.northbridge.example/auth/oidc/callback
```

## Server environment variables

Add the following variables to `services/server/deploy/.env` and restart the server (`docker compose up -d`):

| Variable | Required | Default | Description |
|---|---|---|---|
| `OIDC_ISSUER` | Yes (to enable) | — | HTTPS issuer URL whose `/.well-known/openid-configuration` document returns a matching `issuer` claim |
| `OIDC_CLIENT_ID` | Yes (to enable) | — | OAuth 2.0 / OIDC client ID registered with the identity provider |
| `OIDC_CLIENT_SECRET` | No | — | Client secret for confidential clients (omit for public PKCE-only clients) |
| `OIDC_DISPLAY_NAME` | No | `Single sign-on` | Label shown on the sign-in button (e.g. `Northbridge SSO`) |
| `OIDC_SCOPES` | No | `openid profile email` | Space-separated scopes (must include `openid`) |
| `OIDC_AUTO_PROVISION` | No | `false` | When `false`, only existing or invited accounts can sign in; when `true`, first-time SSO users with a verified email are created automatically |

## Account linking & security

1. Returning SSO users are matched by `(provider_id, sub)`.
2. On first SSO sign-in, redcolumn links an existing local account **only** when the ID token includes `email_verified: true` and a matching email address. Unverified emails are never auto-linked.
3. Administrator accounts and accounts with two-factor authentication turned on are **never** auto-linked, whatever the ID token says. Those users sign in with their password.
4. Single sign-on never skips two-factor authentication. If a user turns it on after their account was linked, SSO sign-in is refused for them and they sign in with email, password and code. Turning two-factor off lets SSO work again.
5. Disabled accounts (`disabled_at` set) are always rejected.
6. `OIDC_CLIENT_SECRET` is never stored in the database.

## Provider examples

### Microsoft Entra ID

- Register an application in **Microsoft Entra admin center -> App registrations**.
- Add a **Web** redirect URI: `https://review.northbridge.example/auth/oidc/callback`.
- Under **Token configuration**, add the optional `email` claim (and ensure `email_verified` is emitted, or pre-create accounts with matching UPN/email).
- Set:
  ```dotenv
  OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0
  OIDC_CLIENT_ID=<application-client-id>
  OIDC_CLIENT_SECRET=<client-secret-value>
  OIDC_DISPLAY_NAME=Microsoft Entra ID
  ```

### Okta

- Create an **OIDC - Web Application** integration with **Authorization Code** enabled.
- Set Sign-in redirect URI to `https://review.northbridge.example/auth/oidc/callback`.
- Set:
  ```dotenv
  OIDC_ISSUER=https://<your-org>.okta.com/oauth2/default
  OIDC_CLIENT_ID=<client-id>
  OIDC_CLIENT_SECRET=<client-secret>
  OIDC_DISPLAY_NAME=Okta
  ```

### Keycloak

- Create a new **OpenID Connect** client with **Standard flow** enabled and **PKCE Code Challenge Method** set to `S256`.
- Add `https://review.northbridge.example/auth/oidc/callback` to **Valid redirect URIs**.
- Set:
  ```dotenv
  OIDC_ISSUER=https://auth.northbridge.example/realms/<realm-name>
  OIDC_CLIENT_ID=redcolumn
  OIDC_CLIENT_SECRET=<client-secret>
  OIDC_DISPLAY_NAME=Keycloak
  ```

### Google Workspace

- Create an **OAuth 2.0 Client ID** (Web application) in Google Cloud Console.
- Add `https://review.northbridge.example/auth/oidc/callback` under **Authorized redirect URIs**.
- Set:
  ```dotenv
  OIDC_ISSUER=https://accounts.google.com
  OIDC_CLIENT_ID=<client-id>.apps.googleusercontent.com
  OIDC_CLIENT_SECRET=<client-secret>
  OIDC_DISPLAY_NAME=Google
  ```
