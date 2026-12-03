# Google SSO and linked GitHub/Slack accounts

Users sign in to Control Center with Google SSO, then open **Settings → Connected
accounts** to link GitHub, Slack, or both through OAuth. Google remains their
Control Center identity. A matched job displays that user's Google full name;
an unmatched job keeps the name supplied by Forge.

This guide covers administrator setup, user linking, and the owner identifiers
that external job producers must supply. The Slack account link is separate
from the incoming webhook used for reservation notifications.

## 1. Choose the application address

Use one browser-facing origin, such as `https://control-center.example.com`.
It must serve the frontend and proxy `/api` to the backend. Register these exact
addresses with the providers, replacing the example hostname:

| Provider | Registered redirect URI | Backend variable |
| --- | --- | --- |
| Google | `https://control-center.example.com` | `GOOGLE_REDIRECT_URI` |
| GitHub | `https://control-center.example.com/api/v1/auth/connections/github/callback` | `GITHUB_OAUTH_REDIRECT_URI` |
| Slack | `https://control-center.example.com/api/v1/auth/connections/slack/callback` | `SLACK_OAUTH_REDIRECT_URI` |

Google returns to the frontend, which completes sign-in through the backend.
GitHub and Slack return directly to their backend callback routes. Keep the
scheme, hostname, port and trailing slash consistent with each registered URI.
Begin sign-in and account linking on this same origin so session cookies reach
the callback. Preserve `X-Forwarded-Proto: https` through the reverse proxy.

Slack requires HTTPS redirect URLs; see its
[OAuth redirect requirements](https://docs.slack.dev/authentication/installing-with-oauth/).
For a local Slack test, use an HTTPS development origin as described below.

## 2. Configure Google SSO

1. In your Google Cloud project, configure the OAuth consent screen/audience for
   the intended Google Workspace users. If the app is in testing, allow the
   intended test users.
2. Create an OAuth client of type **Web application**. Register the Google
   redirect URI from the table above.
3. Put the client credentials and authentication settings in the backend runtime
   configuration:

   ```dotenv
   GOOGLE_OAUTH_ENABLED=true
   GOOGLE_CLIENT_ID=<Google web client ID>
   GOOGLE_CLIENT_SECRET=<Google web client secret>
   GOOGLE_REDIRECT_URI=https://control-center.example.com
   GOOGLE_ALLOWED_DOMAIN=example.com
   GOOGLE_ADMIN_EMAILS=admin@example.com
   LOCAL_LOGIN_ENABLED=false
   ```

4. Restart the backend and confirm a Google sign-in succeeds before asking users
   to link other accounts.

`GOOGLE_ALLOWED_DOMAIN` is required when Google SSO is enabled; set it to your
Workspace domain. `GOOGLE_ADMIN_EMAILS` seeds administrator status when a user is
first created. For existing users, the database role is authoritative. If local
login is kept enabled during rollout, its administrator and standard-user
credentials must also be configured.

Control Center requests `openid email profile`. Google client registration is
described in [Google's web application OAuth guide](https://developers.google.com/identity/protocols/oauth2/web-server).
The backend also requires its normal database configuration and a persistent,
random `SECRET_KEY` of at least 32 characters. All backend replicas must share
that key and the same database.

## 3. Configure GitHub account linking

1. Open GitHub **Settings → Developer settings → OAuth apps → New OAuth App**.
2. Set the homepage to the Control Center origin and the authorization callback
   to the GitHub URI above.
3. Obtain the app's Client ID and generate its Client Secret. Set:

   ```dotenv
   GITHUB_OAUTH_CLIENT_ID=<GitHub OAuth app client ID>
   GITHUB_OAUTH_CLIENT_SECRET=<GitHub OAuth app client secret>
   GITHUB_OAUTH_REDIRECT_URI=https://control-center.example.com/api/v1/auth/connections/github/callback
   ```

4. Restart the backend. **Settings → Link GitHub** should become available.

See [GitHub's OAuth app registration guide](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app).
This integration requests `read:user`, uses PKCE, and reads the authenticated
personal account's stable ID and current login. It does not request repository
access. The existing `GITHUB_TOKEN` setting for repository discovery is a separate
integration and does not enable account linking.

## 4. Configure Slack account linking

1. Create a Slack app at [Slack app management](https://api.slack.com/apps) in
   your development/work workspace.
2. In **OAuth & Permissions**, add and save the Slack redirect URL from the table.
3. Configure **User Token Scopes** `openid` and `profile`. These are the scopes
   requested by this implementation; `email` is not needed. Keep bot, message,
   webhook and legacy `identity.*` scopes out of this linking flow. Slack's
   [OpenID setup example](https://docs.slack.dev/tools/java-slack-sdk/guides/sign-in-with-slack/)
   documents the user-scope configuration.
4. Under **Basic Information → App Credentials**, obtain the **Client ID** and
   **Client Secret**. Put them in backend runtime configuration:

   ```dotenv
   SLACK_OAUTH_CLIENT_ID=<Slack app client ID>
   SLACK_OAUTH_CLIENT_SECRET=<Slack app client secret>
   SLACK_OAUTH_REDIRECT_URI=https://control-center.example.com/api/v1/auth/connections/slack/callback
   # Optional: only needed when the job producer emits bare Slack member IDs.
   JOB_OWNER_SLACK_WORKSPACE=T0123456789
   ```

5. Restart the backend and reload Settings. **Link Slack** becomes enabled when
   all three `SLACK_OAUTH_*` values are populated. A workspace that restricts app
   installation/authorization may require its administrator to approve the app.
6. Sign in to Control Center through Google, select **Link Slack**, and authorize
   the intended Slack account/workspace. Returning to Settings should show
   **Linked**, the Slack profile name, member ID and workspace ID.

The flow uses Slack's OpenID authorization and token endpoints and verifies the
signed identity token. Slack's own consent page may say “Sign in with Slack”;
in Control Center this adds a connection to the existing Google session.
See [Slack's Sign in with Slack guide](https://docs.slack.dev/authentication/sign-in-with-slack/).

No bot token, signing secret, incoming webhook, slash command, or event
subscription is needed by this implementation. It cannot read or send messages.
One Slack workspace/member pair can belong to only one Control Center user, and
one Control Center user currently has one Slack connection. Reconnecting to a
different workspace replaces that user's previous Slack connection.

## 5. Apply configuration to the backend

Client secrets belong only on the backend. Do not put them in `VITE_*` variables,
commit populated environment files, or paste secrets into issue/PR descriptions.

- **Separate local processes:** use the ignored `backend/.env` and start the
  backend from the `backend` directory. Restart after changes; Settings does not
  edit OAuth application credentials.
- **Docker Compose:** use the root `.env` (see `.env.example`). Both Compose files
  pass the provider variables to the backend. Recreate the backend after edits,
  for example `docker compose -f docker-compose.dev.yml up -d --force-recreate backend`.
- **OpenShift:** store these keys in a Secret and inject them into the backend
  deployment. For example, prepare a protected file outside the repository
  containing only the OAuth/authentication settings, then run:

  ```sh
  oc -n <namespace> create secret generic psap-control-center-oauth \
    --from-env-file=/secure/path/control-center-oauth.env \
    --dry-run=client -o yaml | oc -n <namespace> apply -f -
  oc -n <namespace> set env deployment/psap-control-center-backend \
    --from=secret/psap-control-center-oauth
  oc -n <namespace> rollout restart deployment/psap-control-center-backend
  oc -n <namespace> rollout status deployment/psap-control-center-backend
  ```

Deploy backend and frontend images containing this feature. Backend startup
creates the `account_connections` and `user_identities` tables; the existing
Control Center database must remain persistent. No job-history rewrite is needed.
A configured provider button only confirms that the required values are present;
a completed real authorization confirms that the registration works.

## 6. User workflow and verification

1. Sign in with the Google account that should own the associations.
2. Open **Settings → Connected accounts**. Check the Control Center profile name.
3. Select **Link GitHub** and/or **Link Slack**, complete the provider consent,
   and check that the intended account is listed as **Linked**.
4. Open a job whose recorded owner matches one of the identifiers below. Its
   visible Owner should be the Google full name. It should also appear under
   **My jobs**, even if it was started outside Control Center.
5. Open an unmatched job and confirm that its Forge owner remains visible.
6. Use **Disconnect** to remove a provider association. **Reconnect** refreshes
   the provider identity, including a changed GitHub login.

A link made while using a local test account belongs to that local account.
It does not automatically move to a Google account with a similar name or email.
To move it, disconnect from the original Control Center account, sign in through
Google, then link again. A conflict message means that provider identity is
already connected to another Control Center user.

## Job matching and Forge producer requirements

The Google subject is the stable identity; the current Control Center profile
supplies the full name. A recorded Control Center requester takes precedence over
an external owner match. Otherwise the resolver accepts the following exact,
case-insensitive owner values:

| Identity | Example `spec.owner` from Forge/Fournos | Matching requirement |
| --- | --- | --- |
| GitHub | `octocat`, `@octocat`, `github:octocat`, `https://github.com/octocat` | That GitHub login is OAuth-linked to the user |
| Slack | `slack:T0123456789:U0123456789` or `T0123456789:U0123456789` | Both workspace and member ID match the linked account |
| Slack, single configured workspace | `U0123456789` or `<@U0123456789>` | Member ID matches and `JOB_OWNER_SLACK_WORKSPACE` matches the linked workspace |
| Google | `person@example.com` | Email belongs to a recorded, verified Google SSO identity |

Prefer the workspace-qualified Slack form in external producers. The account
link does not change Forge's producer: it must already emit, or be updated to
emit, one of these identifiers. Human Slack display names and arbitrary unrelated
usernames cannot reliably identify a person; those jobs retain the Forge name.
An ambiguous handle also remains unmatched. Source PR authors are not treated as
job requesters.

For signed-in viewers, the shared resolver covers live jobs, history, job details,
CPT submissions, schedules and child runs, calendar locks, and cluster queues.
Existing and future jobs resolve when read. **My jobs** uses matches before
pagination. Successful Google sign-ins update the profile name. Provider profile
names never replace the Google name.

Raw owners stay in the stored record, API owner field and YAML for provenance;
`user_association.display_name` supplies the visible name. Disconnect removes
provider-based matches; a recorded requester or independently matched Google
email can still associate a job. Anonymous views keep the existing public
Forge-owner behavior. Association never grants additional job permissions.

## Local preview and Slack HTTPS testing

The isolated preview runs real GitHub/Slack provider flows, creates the local
user `oauth-demo` with password `local-demo-only`, and keeps its database and
signing key in the system temporary directory under `psap-real-oauth-preview`.
It disables Google SSO and does not start production integrations or serve job
history. Use the normal application with Google configured to test the complete
Google → linked provider → real job flow.

With backend dependencies installed, run from `backend`:

```sh
PYTHONPATH=. python dev/account_preview.py
```

Run from `frontend` in another terminal:

```sh
VITE_API_PROXY_TARGET=http://127.0.0.1:8022 npm run dev -- --host 127.0.0.1 --port 5178 --strictPort
```

The GitHub-only local callback can be
`http://127.0.0.1:5178/api/v1/auth/connections/github/callback`.
For Slack, use an approved HTTPS development reverse proxy/tunnel forwarding to
frontend port **5178**, including `/api`. Slack's guide describes using a tunnel
host for development. Register
`https://YOUR-DEV-HOST/api/v1/auth/connections/slack/callback` and set the identical
`SLACK_OAUTH_REDIRECT_URI` in `backend/.env`. If Vite rejects the forwarded host,
allow that specific hostname in its `server.allowedHosts` configuration.

Restart the backend, open **https://YOUR-DEV-HOST/settings**, and sign in there
before linking. Starting on `127.0.0.1` then returning to a tunnel host loses the
session/state cookies. When testing the normal app with Google, also register
that HTTPS frontend origin as Google's redirect URI and update
`GOOGLE_REDIRECT_URI`. Do not expose a production database through a development
preview.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Link button disabled | All three provider variables must be nonempty in the running backend, followed by restart and Settings refresh. A Slack webhook or GitHub repository token does not count. |
| Slack rejects the callback | Use HTTPS and ensure the saved Slack Redirect URL and `SLACK_OAUTH_REDIRECT_URI` match. |
| Slack reports invalid scopes | Use OpenID user scopes `openid profile`, not bot/message or legacy `identity.*` scopes. |
| Callback returns 401 or linking fails/expires | Start from a signed-in session on the callback's origin; keep the same browser session, finish within ten minutes, and verify proxy/cookie settings and consistent signing keys. |
| Already linked to another user | Disconnect from the original Control Center user before linking to the intended Google account. |
| Linked but a job keeps its Forge owner | Compare the raw owner with the supported formats; check Slack workspace/member IDs and any recorded requester. A display name alone is insufficient. |
| Google name looks old | Sign in through Google again to refresh the profile. Reconnecting GitHub/Slack does not change the Google name. |

OAuth state is signed, short-lived, and bound to the initiating user and session.
Provider access tokens are used for verification and are not stored. Failed or
cancelled authorization preserves an existing link. Tests mock provider networking;
a passing test suite does not establish that a live Slack app is configured.
