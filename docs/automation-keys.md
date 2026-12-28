# Automation keys

Automation keys are scoped registry credentials for CI/CD, deployments, and other unattended Docker/OCI flows. Use them instead of putting a user's account password in a pipeline.

Keys authenticate to the existing registry token endpoint. They **do not** create browser sessions or authorize web administration/API management requests. Manage keys through an authenticated web session.

## Create a key

1. Sign in and open **Automation keys → Create key**.
2. Give the key a descriptive name, such as `GitHub Actions — release`.
3. Choose expiration (90 days is the default recommendation).
4. Add one or more resource grants. Choose **Project** or **Image**, select the resource from its dropdown, and select operations. Changing the grant type clears its previous selection.
5. Save the generated Docker username and secret in your CI secret manager, or use **Download JSON** in the save-key dialog. The secret is shown **once** and cannot be retrieved or downloaded from the list later.

The JSON download is generated locally in your browser and contains `version`, key `id`/`name`, `registryHost`, `username`, `secret`, `grants`, and `expiresAt`. It includes the **unencrypted secret**: protect it like a password, keep it out of Git, and import it into a secret manager. It is not a Docker `config.json`. Closing the dialog clears the one-time credentials from UI state; there is no backend endpoint to recover or download them afterward.

| Grant type | Target example  | Applies to                                                                                                                 |
| ---------- | --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Project    | `dockyard`      | Every image under `dockyard/`, including future images and existing deeper legacy paths. Does not match `dockyard-tools/`. |
| Image      | `dockyard/init` | Only this exact image, including its tags. Does not match `dockyard/web` or `dockyard/init-extra`.                         |

Allowed operations are `pull`, `push`, and `delete`. Grants are additive: a project pull grant plus an image push grant permits pulling that project's images but pushing only the selected image. There are no wildcard/admin/catalog grants.

Project targets must already exist. The UI dropdown lists existing projects and configured/discovered images, including reserved images without tags and existing legacy repository paths. To select an exact image before its first push, create/reserve it from its project page first, or choose a project grant for future images. The management API also permits an exact `project/image` grant for a future image in an existing project. Nonconforming legacy image grants must target an existing repository. The `project/image` creation policy remains enforced.

For typical Docker builds, grant **pull + push** to the intended resource. Cross-repository blob mounting may request pull access to a source image; add that source grant if your workflow needs it. Delete is separate and should be reserved for intentional cleanup jobs.

## Docker login

The generated username has the form `_key_<uuid>` and the secret has the prefix `dk_`. Use the key username, **not** the owner's username:

```sh
# Inject these variables from your CI secret manager.
printf '%s' "$DOCKYARD_KEY" | docker login cr.guneet.dev \
  --username "$DOCKYARD_KEY_USERNAME" --password-stdin

docker build -t cr.guneet.dev/dockyard/init:"$IMAGE_TAG" .
docker push cr.guneet.dev/dockyard/init:"$IMAGE_TAG"
docker logout cr.guneet.dev
```

Use your public registry hostname/port, shared with the UI. Require HTTPS over untrusted networks. Do not commit key secrets, place them in Docker build arguments, put them directly in shell commands, or enable shell tracing while handling them. Prefer isolated Docker credential storage on shared runners.

## GitHub Actions example

Create repository/environment secrets named `DOCKYARD_KEY_USERNAME` and `DOCKYARD_KEY`. A release workflow can use them as follows:

```yaml
steps:
  - uses: actions/checkout@v4
  - name: Login, build, and push
    env:
      DOCKYARD_KEY_USERNAME: ${{ secrets.DOCKYARD_KEY_USERNAME }}
      DOCKYARD_KEY: ${{ secrets.DOCKYARD_KEY }}
      IMAGE_TAG: ${{ github.sha }}
    run: |
      printf '%s' "$DOCKYARD_KEY" | docker login cr.guneet.dev --username "$DOCKYARD_KEY_USERNAME" --password-stdin
      docker build --target init -t "cr.guneet.dev/dockyard/init:$IMAGE_TAG" .
      docker push "cr.guneet.dev/dockyard/init:$IMAGE_TAG"
  - name: Logout
    if: always()
    run: docker logout cr.guneet.dev
```

Grant only the exact image or project this workflow publishes. Use separate keys for build, deployment, and cleanup jobs rather than sharing a broad key across unrelated workflows.

## Ownership and role limits

- Every key belongs to the user who created it. That owner can list/extend/rotate/revoke their keys; admins can list/extend/rotate/revoke all keys. Secrets and secret hashes are never returned in key listings.
- Viewers can create only pull keys. Maintainers/admins can create pull/push/delete grants, but the key never gains browser/admin privileges.
- Effective registry actions are the intersection of **requested actions**, **key resource grants**, and the owner's **current role**. A demoted owner cannot keep write access through a previously created key.
- Disabling the owner prevents future authentication with all their keys. Deleting an owner deletes their keys through the database foreign key.
- A scoped key does not fall back to anonymous public-read permissions outside its grants. Anonymous public pulls are a separate client flow.
- Private projects/images remain private to anonymous clients; an authorized scoped key can read them because its active owner has authenticated read access.

Project/image settings and account roles are checked when issuing tokens. Caddy continues to forward the client's bearer token unchanged; it does not insert an internal service credential.

## Expiration, revocation, and rotation

Keys can expire or be explicitly revoked. Creation defaults to 90 days; the API permits a future expiry up to one year, or `null` for no expiration. Use finite expiry wherever possible. The **Automation keys** page lists keys in a table showing each key's Docker username (with a copy button), status, owner (for admins viewing other users' keys), granted resources/actions, when it was last used (its last successful authentication) and last rotated, expiry, and creation. The creation column is hidden on mid-sized screens next to the sidebar. Keys with more than two grants show the first two and a **+N more** toggle. Active keys expiring within 14 days have their expiry highlighted with a warning icon. Search matches key names, Docker usernames, owners, and grant targets. Filter by status (and by owner for admins), sort by newest, name, most recently used, or soonest expiry (active keys first), and page through 25 keys at a time. Rotation resets the last-authenticated timestamp for the replacement secret.

Revocation blocks **new token requests** immediately. Distribution validates already-issued JWTs without calling back to the app, so previously issued authorization can remain valid for up to five minutes. JWT expiry is also capped at the key's expiry: it cannot outlive an expiring key. Previously downloaded images cannot be revoked.

### Extend a key's expiry

1. Open **Automation keys**, open the key's actions menu (**⋯**), and choose **Extend expiry**.
2. Choose the new expiration: 30 days, 90 days, 1 year, or no expiration. It counts from now, not from the current expiry, and the dialog shows the exact resulting date. Choices that would end before the current expiry are unavailable. **No expiration** is never selected for you, even if it is the only choice left.
3. Choose what happens to the secret:
   - **Keep the current secret** (default): only the date changes. Pipelines keep working and no CI secret needs an update.
   - **Also rotate the secret**: the key gets the new date and a new secret in one step. The old secret stops working immediately, with no grace period. Save the new secret from the one-time dialog and update your CI secret manager, as for a rotation.

The key ID, Docker username, owner, name, and grants never change. The same people who can rotate a key can extend it.

An **expired** key can be extended only with a new secret, so an old secret never starts working again. Revoked keys and keys of a disabled owner cannot be extended, and a key without an expiry has nothing to extend.

Extending without rotating does not clear failed sign-in lockouts; rotating does. If two people change a key at the same time, a later expiry is never shortened and a revoked key stays revoked.

If the dialog says **No reply from Dockyard**, the change may already be saved. Check the current expiry it shows before trying again. If you were also rotating, the old secret may have stopped working and the new one was never shown: close the dialog and use **Rotate** to get another secret. If the key is still expired, extend it again instead.

### Rotate a key

To rotate an active key in place:

1. Open **Automation keys**, open the key's actions menu (**⋯**), choose **Rotate**, and confirm the warning.
2. Save the new secret from the one-time dialog, or use **Download JSON**. The key ID, Docker username, owner, name, grants, and expiration stay unchanged; rotation alone does not extend its lifetime or permissions.
3. Update the CI secret manager immediately and sign in again with Docker. The old secret cannot obtain new registry tokens once rotation succeeds. There is **no overlap/grace period** for the old secret.
4. Confirm the workflow succeeds. Already-issued registry JWTs may remain valid for up to five minutes, capped by the key's expiry.

Only an active key can rotate: expired, revoked, and disabled-owner keys are rejected. To keep using an expired key, extend it with a new secret. If you lose the replacement secret, rotate the active key again; it cannot be recovered. Concurrent rotations are serialized, and only the most recently committed secret remains usable. Coordinate rotation with other operators.

For a zero-downtime rollout, create a separate key with the same or narrower grants, update and verify the workflow, then revoke the old key instead of rotating it in place.

Changing a user's password does not rotate their automation keys. Rotate or revoke those separately if a key or account is compromised. Key creation/extension/rotation/revocation is recorded in audit history without secrets or hashes; extensions show the old and new expiry and whether the secret was rotated; registry pushes identify the key username in the actor field.

## Management API

These routes require a normal browser session; keys cannot use them to mint more keys:

- `GET /api/keys`: own key metadata, or all keys for an admin.
- `POST /api/keys`: create an owner-bound key and return the secret once.
- `POST /api/keys/<uuid>/rotate`: rotate an owned active key, or any active key for an admin. Takes no body and returns the replacement credentials once with `Cache-Control: no-store`. Other users' keys return 404; inactive keys return 409. The key itself cannot authorize this request.
- `POST /api/keys/<uuid>/extend`: extend an owned key's expiry, or any key's for an admin. The body is described below. Returns the key's details with `Cache-Control: no-store`, plus the replacement `secret` once when rotating. Other users' keys return 404. Revoked, disabled-owner, and non-expiring keys, expired keys without `rotate`, and dates that are not later than the current expiry return 409. The key itself cannot authorize this request.
- `DELETE /api/keys/<uuid>`: revoke an owned key, or any key for an admin.

Creation accepts:

```json
{
  "name": "release-init",
  "grants": [
    { "type": "image", "target": "dockyard/init", "actions": ["pull", "push"] }
  ],
  "expiresAt": "2027-01-01T00:00:00Z"
}
```

Extension requires both fields. `expiresAt` follows the same limits as creation: a future date up to one year away, or `null` for no expiration. With `"rotate": true`, the new date and new secret are saved together or not at all:

```json
{ "expiresAt": "2027-06-01T00:00:00Z", "rotate": false }
```

Choose an actual future expiration when using the API. Browser writes require an exact `Origin` match with `APP_URL`, and raw registry automation uses Docker's Basic-to-bearer token exchange rather than session cookies.

## Upgrade

The migration job creates the `access_keys` table and adds its nullable `rotated_at` timestamp before web startup. Existing keys and their credentials remain unchanged by the upgrade. Only SHA-256 hashes of cryptographically random secrets are stored; rotation replaces the hash atomically with its audit event. The signing keys from `init` remain separate from automation credentials and TLS certificates.

Back up the database along with registry data and signing material, protect CI secrets, and never delete data volumes to revoke a key.

[Documentation index](README.md) · [Projects and images](projects.md) · [Authentication](reference.md#access-model)
