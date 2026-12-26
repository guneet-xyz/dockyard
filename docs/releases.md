# CI/CD and releases

GitHub Actions publishes four Docker/OCI images to the Dockyard instance at `cr.guneet.dev`:

- `cr.guneet.dev/dockyard/init`
- `cr.guneet.dev/dockyard/migrate`
- `cr.guneet.dev/dockyard/web`
- `cr.guneet.dev/dockyard/ingress`

Every published tag is a multi-architecture image index containing **`linux/amd64` and `linux/arm64`**. All four images share the same source revision and release version. Buildx produces OCI provenance and SBOM attestations and uses separate GitHub Actions build-cache scopes per Dockerfile target and architecture. Every action in the CI and release workflows is pinned to a full commit SHA with a version comment. CI does not publish PostgreSQL or Distribution images, deploy the running registry, or push npm packages.

## One-time GitHub and registry setup

1. In the `cr.guneet.dev` Dockyard UI, create the `dockyard` project. Create an automation key owned by an enabled maintainer/admin, with a **Project** grant targeting `dockyard` and actions **pull + push**. No delete or administration grant is needed. A project grant covers all four images and their first pushes; with exact-image grants, reserve each image and grant access to all four instead.
2. In **GitHub → guneet-xyz/dockyard → Settings → Environments**, create/select the **`release`** environment and add its environment secrets:

   | Secret            | Value                                             |
   | ----------------- | ------------------------------------------------- |
   | `DOCKER_USERNAME` | The generated `_key_<uuid>` Docker username.      |
   | `DOCKER_PASSWORD` | Its `dk_…` secret, not the owner's user password. |

   The build, smoke-test, and tagging jobs in **Release and publish** each declare `environment: release` directly, so GitHub resolves the secrets in those jobs after any environment approvals/protection rules are satisfied. Registry secrets are not passed across a reusable-workflow boundary, inherited by CI, or passed to image builds; the smoke-test jobs use them only to pull the pushed digests and log out before running test tooling. If deployment-branch restrictions are enabled for this environment, allow **main** (the workflow only runs on main). Release preparation and CI jobs remain outside this environment.

3. Under **Settings → Actions → General → Workflow permissions**, enable **Allow GitHub Actions to create and approve pull requests**. If the repository's organization restricts Actions, allow the pinned official Docker actions and Google's Release Please action. The release preparation job requests narrowly scoped contents, issue/label, pull-request, and workflow-dispatch permissions; test/build jobs only need contents read.
4. Push this configuration to `main`. Pull requests and other branches run quality/integration checks without registry secrets or publishing rights. The release/publishing workflow is restricted to `main` in `guneet-xyz/dockyard`; forks must deliberately change that guard and configure their own secrets before publishing.

The registry must be reachable from GitHub-hosted runners over HTTPS with a publicly trusted certificate. Keep its existing Dockyard Basic-to-bearer authentication and forward `Authorization` through its proxy unchanged. This pipeline uses ordinary `docker/login-action` credentials, not browser sessions, proxy bypass credentials, or an internal service token. Secrets are used for registry login only, never as Docker build arguments, image labels, or committed files. Rotate the key from Dockyard and update `DOCKER_PASSWORD` when needed; the username stays unchanged. Before the key expires, [extend its expiry](automation-keys.md#extend-a-keys-expiry) while keeping the current secret; no GitHub secret needs to change.

Before building, each build job requests a scoped token and checks that the registry grants both `pull` and `push` for its exact `dockyard/<image>` path. This check uploads nothing and never prints credentials or bearer tokens. Successful Docker login alone does not prove write access. If preflight reports insufficient permissions, create a replacement key with a `dockyard` project **pull + push** grant owned by an enabled maintainer/admin, then update both secrets in the `release` environment and retry. Changing the workflow cannot expand a key's grants or its owner's role.

## Automatic versions from conventional commits

Release Please maintains one release PR for the whole application, updating `package.json`, `.release-please-manifest.json`, and `CHANGELOG.md`. There are no independent component versions or npm publication. Generated `CHANGELOG.md` and `.release-please-manifest.json` are excluded from Prettier so their generated formatting does not fail CI; the manifest is still parsed and checked against the package version in unit tests.

| Commit example                                       | Version impact               |
| ---------------------------------------------------- | ---------------------------- |
| `fix: handle interrupted image uploads`              | Patch                        |
| `feat: add retention policies`                       | Minor                        |
| `feat!: change registry authentication`              | Minor while 0.x, then major  |
| Any conventional commit with `BREAKING CHANGE:`      | Minor while 0.x, then major  |
| `docs:`, `test:`, `chore:` without a breaking change | No release bump on their own |

Use conventional commit messages when committing directly, or use a conventional **PR title** when squash-merging. For a breaking-change footer, preserve it in the squash commit body. A batch of commits takes the highest applicable bump, not one release per commit.

While Dockyard is on `0.x`, `bump-minor-pre-major` makes breaking changes bump the minor version (for example `0.2.1` → `0.3.0`) instead of releasing `1.0.0`; `feat` and `fix` keep their normal minor and patch bumps. `1.0.0` will be released deliberately with a `Release-As: 1.0.0` commit footer (or `release-as` in the config), not by an incidental breaking change.

The first public release starts at **`0.1.0`**, matching the bootstrap package version; there is no prior Git release/tag to seed. The empty manifest bootstraps the first release from existing conventional history. After that, Release Please tracks the last released version automatically. Do not manually change the manifest or package version for normal releases.

**Merge the release PR to approve a stable release.** Release Please then creates the Git tag `vMAJOR.MINOR.PATCH` and a GitHub release with generated notes. Stable publication runs in the same workflow using Release Please's exact release SHA, not whatever happens to be the latest branch head. Quality, unit, registry integration, Docker CLI, and browser checks must pass for that source before any image is pushed.

Only the built-in `GITHUB_TOKEN` is used for GitHub release operations; no PAT or third secret is required. Bot-created PRs and tags normally do not trigger more workflows. To avoid that trap, the release workflow explicitly dispatches the **Quality and integration** workflow on newly created/updated release-PR branches, and starts its environment-bound publication jobs after checks. Manual CI dispatch is also available on a release-PR branch if a check needs rerunning; it only runs checks and cannot publish. **Release and publish** has no manual trigger. Choose the resulting quality-check status when configuring branch protection.

## Published tags

For a stable `v1.2.3` release, each of the four images receives:

| Image tag | Meaning                                                                |
| --------- | ---------------------------------------------------------------------- |
| `v1.2.3`  | Full stable version, matching the Git tag; use it for every service.   |
| `v1.2`    | Latest stable patch in that minor line.                                |
| `v1`      | Latest stable release in that major line (no `v0` alias is generated). |
| `latest`  | Most recently published stable release.                                |

These are the only tags. Version tags always carry the `v` prefix; no unprefixed copies (`1.2.3`, `1.2`, `1`) are published. There are no `edge`, `sha-…`, PR, feature-branch, `local`, or prerelease image tags.

**Images are published only from releases.** A push to `main` that does not create a release runs only Release Please (and CI dispatch for its release PR); nothing is built, tested for publication, or pushed.

Only the latest 2 versions of each Dockyard image are sure to stay on `cr.guneet.dev`. Older ones can be deleted at any time. If you pin a version, upgrade before it is removed, or [build that version](deployment/build.md) from its Git tag.

- A version is a full release such as `v1.2.3`. The latest 2 are the 2 highest version numbers.
- An alias such as `v1.2` is deleted together with the version it points to. The image that `latest` points to always stays.
- Pinning a digest does not keep an old image available. If you build the version yourself, its digest will be different.
- Tags from before `v0.3.0` can be deleted too: unprefixed versions such as `0.2.0`, plus `edge` and `sha-<commit>`. Do not use them.

This applies only to Dockyard's own images on `cr.guneet.dev`. Dockyard does not delete old versions from your registry.

## How images are built, tested, and tagged

When Release Please creates a release, and after full CI passes on the exact release commit, **Release and publish** runs three stages:

1. **Build:** each Dockerfile target is built separately for each platform on a native runner (`ubuntu-24.04` for `linux/amd64`, `ubuntu-24.04-arm` for `linux/arm64`), with at most four builds in parallel. Each build is pushed **by digest only**, with its SBOM and provenance attestations, so no tag points to it yet.
2. **Smoke test:** for each platform, on its native runner, the four pushed digests are pulled and started together as the `deploy/compose.yaml` stack (using a local-only `DOCKYARD_IMAGE_PREFIX`/`DOCKYARD_IMAGE_TAG` and `--pull never`, so nothing else can be substituted). The stack must become healthy, `init` and `migrate` must exit successfully, and the registry integration and Docker CLI push/pull checks from CI must pass against it.
3. **Tag:** only after both platforms pass, each image's two tested digests are combined with `docker buildx imagetools create` into one multi-architecture index carrying all of its tags. The run summary records each image's index digest and tags.

Publication is serialized across release runs and is not canceled halfway through. A registry cannot atomically update tags across four repositories, so **wait for the entire workflow to succeed** before upgrading, and pin a full version (preferably with its digest) rather than treating floating aliases as an atomic deployment.

## Use published images with Compose

Preserve existing secrets and data. Set these non-secret values in your deployment `.env`:

```dotenv
DOCKYARD_IMAGE_PREFIX=cr.guneet.dev/dockyard
# Replace with a version whose entire publication workflow has succeeded.
DOCKYARD_IMAGE_TAG=v1.2.3
```

Then omit the local-build override:

```sh
# Login first if the project/images are private; use a separate pull-only key.
docker login cr.guneet.dev
docker compose --env-file .env -f deploy/compose.yaml pull
docker compose --env-file .env -f deploy/compose.yaml up --wait --wait-timeout 240
```

`DOCKYARD_IMAGE_PREFIX` affects only image locations, not your deployment's public `APP_URL`, registry token issuer, or persistent volume names. `init` and `migrate` still run as one-off startup jobs before web. Local source builds remain available with `deploy/compose.build.yaml` and `DOCKYARD_IMAGE_TAG=local`.

## Failed publication and recovery

A GitHub release/tag may already exist when a build, smoke test, or push fails. Fix the cause (key expiry/grants, registry availability, build or smoke-test failure), then use **Re-run failed jobs** on that workflow run. Successful jobs, including release preparation, are kept; failed jobs and the jobs that depend on them run again from the same source commit. Do not create another version just to retry an upload. A failure before tagging leaves only untagged digests in the registry; a failure while tagging may leave some of the four images tagged, which the re-run completes. If the released source itself fails to build or start, re-running cannot help: fix it on `main` and release a new version.

There is no manual republish trigger. If a failed run can no longer be re-run, republishing an existing release requires a reviewed, one-off workflow change that builds that release from its tag, following the same CI, smoke-test, and tagging steps.

This setup does not upload anything locally or modify GitHub repository settings/secrets automatically. Add the secrets, enable PR creation, and push the committed workflow configuration to activate it.

[Documentation index](README.md) · [Build setup](deployment/build.md) · [Automation keys](automation-keys.md)
