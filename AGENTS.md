# Agent Instructions — k8s-build-transfer

This repository is **half of a two-action GitOps pipeline**. It never deploys to Kubernetes itself. Changes here must stay compatible with the sibling repo **k8s-receive-apply**, which applies manifests written by this action.

**Sibling repo:** `../k8s-receive-apply` (or `fantasyflip/k8s-receive-apply` on GitHub)

---

## System overview

```mermaid
flowchart LR
    AppRepo["App repo\nDockerfile + deployment/"]
    BuildTransfer["k8s-build-transfer\n(this repo)"]
    GHCR["GHCR\nghcr.io/org/repo:branch-sha"]
    InfraRepo["Infra repo\nnamespace/{ns}/..."]
    ReceiveApply["k8s-receive-apply"]
    K8s["Kubernetes cluster"]

    AppRepo --> BuildTransfer
    BuildTransfer --> GHCR
    BuildTransfer --> InfraRepo
    InfraRepo --> ReceiveApply
    ReceiveApply --> K8s
```

| Phase | Repo | Trigger | Output |
|-------|------|---------|--------|
| Build & transfer | **k8s-build-transfer** (this) | Push to app repo | Docker image on GHCR + commits to infra repo |
| Apply | k8s-receive-apply | Push to infra repo (`[CI]` in message) | `kubectl apply` to cluster |

---

## This repo's responsibility

**k8s-build-transfer** is a composite GitHub Action that:

1. Builds an **ARM64** Docker image and pushes it to **GHCR** (`ghcr.io/{repo}:{branch}-{sha}`)
2. Patches `deployment.json` in the app repo with the new image URL (commit with `[skip ci]`)
3. Copies pod manifests from the app repo to the infra repo
4. Manages **namespace-level shared ingress** — merges new rules into `namespace/{namespace}/ingress.json`

### Entry point

- `action.yml` — orchestrates all steps; primary file for workflow changes

### Sub-actions (`actions/`)

| Action | Purpose |
|--------|---------|
| `checkIngress/` | Detect whether ingress exists in infra repo; copy if missing |
| `checkIngressDiff/` | Compare source vs infra ingress rules |
| `mergeIngress/` | Append new ingress rules; **fail on duplicate host** |
| `generateCommitMessage/` | Build tagged commit messages for infra repo |
| `generateImageUrl/` | Produce `ghcr.io/{repo}:{branch}-{sha}` |
| `updateImageUrl/` | Patch container image in `deployment.json` |

### Shared utilities

- `utils.js` — deep equality helpers for ingress diffing

---

## Cross-repo contract (do not break)

k8s-receive-apply depends on conventions defined here. Any change to these requires a coordinated update in both repos.

### Commit message tags

| Tag | Set by | Consumed by receive-apply |
|-----|--------|---------------------------|
| `[CI]` | All infra-repo commits | Workflow filter: `contains(message, '[CI]')` |
| `[N={namespace}]` | All infra-repo commits | Extracted as `RT_NAMESPACE` for `kubectl apply -n` |
| `[H={hostname}]` | New ingress commits only | Cloudflare DNS A record when `set-cf-dns: true` |

Example messages produced:

```
chore(k8s): Add ingress for my-app to namespace production from org/my-app [CI][N=production][H=app.example.com]
chore(k8s): Copy pod my-app from org/my-app to namespace production [CI][N=production]
```

### Infra repo layout (written by this action)

```
infra-repo/
└── namespace/
    └── {namespace}/
        ├── ingress.json              # shared per namespace
        └── {app-name}/
            ├── deployment.json       # must be JSON, not YAML
            └── service.yaml
```

### App repo layout (expected input)

```
app-repo/
├── Dockerfile
└── deployment/          # configurable via deployment-path input
    ├── ingress.json
    └── pod/
        ├── deployment.json
        └── service.yaml
```

### Runtime environment variables

| Variable | Set by | Used for |
|----------|--------|----------|
| `RT_INGRESS_EXISTS` | checkIngress | Conditional ingress logic |
| `RT_INGRESS_IDENTICAL` | checkIngressDiff | Skip merge when identical |
| `RT_CHANGES_MADE` | git diff step | Whether to commit ingress |
| `RT_NEW_HOST` | checkIngress / mergeIngress | `[H=...]` tag in commit message |
| `RT_COM_MSG` | generateCommitMessage | Infra ingress commit message |
| `RT_IMG_URL` | generateImageUrl | Docker tag and deployment patch (also action output `image-url`) |
| `RT_CACHE_MOUNTS` | Detect cache mounts step | Whether to restore/inject/extract BuildKit cache mounts |

---

## When making changes

### Always consider the sibling repo

- Changing commit message format → update `generateCommitMessage/` **and** namespace/hostname parsing in k8s-receive-apply `action.yml`
- Changing infra repo paths → update `commit-file-pattern` default in receive-apply
- Adding new manifest types → ensure receive-apply's changed-files pattern includes them
- Changing image URL format → verify `updateImageUrl/` and that GHCR pull secrets still work

### Code conventions

- **Node.js 24** (`using: node24`) for sub-actions; composite steps use **bash**
- Only dependency: `@actions/core`
- Sub-actions are JavaScript actions in `actions/*/action.yml` + `*.js`
- Image builds are **linux/arm64 only**. App repos are private, so they run on x86 `ubuntu-latest`. Consumer Dockerfiles should build with `FROM --platform=$BUILDPLATFORM` (see `templates/Dockerfile.nuxt`) so only the runtime stage uses QEMU. QEMU is set up only when `runner.arch != 'ARM64'`
- Docker build uses `context: source` (consumer Dockerfiles must use standard `COPY` paths, not `COPY source/...`)
- Image tag format: `{branch}-{full-sha}` — not semver or `:latest`

### Known quirks (preserve or fix deliberately)

1. **Shared ingress per namespace** — multiple apps append rules; never overwrite the whole file
2. **Duplicate host protection** — `mergeIngress` errors if host exists with different rules
3. **Single infra commit** — ingress changes and pod manifests are committed together in one push to `infra-branch` (fixed in v1.3.0; previously `copy_folder` hardcoded `main`)
4. **Source repo round-trip** — `deployment.json` is committed back to app repo with `[skip ci]`

### Performance

- Before v1.3, ~85–90% of the job time was `pnpm build` under QEMU (7–10 min per app). The fix is cross-building in the consumer Dockerfile (`templates/Dockerfile.nuxt`), not something inside this action
- In `mode: full`, the Docker build runs in the **background** while ingress steps execute. Each composite step is its own shell, so `wait <pid>` cannot be used across steps. The build writes its exit code to `$RUNNER_TEMP/docker-build.exit`, and the wait step polls for that file
- `mode: build` / `mode: transfer` split the job so the build can run in parallel with consumer tests. `transfer` verifies that the image exists with `docker buildx imagetools inspect`
- Layer cache: `type=gha` needs `crazy-max/ghaction-github-runtime` because `run:` steps don't get `ACTIONS_RUNTIME_TOKEN`. `registry` uses `ghcr.io/{repo}:buildcache`. Both use `ignore-error=true`
- Cache mounts: `reproducible-containers/buildkit-cache-dance` + `actions/cache`, enabled automatically when the Dockerfile has `--mount=type=cache`. A `lookup-only` check skips restore/inject/extract on an exact key hit (unchanged lockfile, so the install layer is cached anyway). Restoring and injecting cost ~31 s on fmdb, which is pure overhead when the layer is cached. Keep `actions/cache` (restore + post-save) before `buildkit-cache-dance`: post steps run in reverse order, so extraction happens before the save
- Docker `context: source`, so the app `.dockerignore` applies and infra/action files are excluded from the build context

### Sub-action resolution

Composite `uses: ./actions/*` paths resolve from the **job workspace**, not `$GITHUB_ACTION_PATH`. At job start, copy `actions/`, `utils.js`, and `package.json` from `$GITHUB_ACTION_PATH` into the workspace, then run `npm ci` so node16 sub-actions can resolve `@actions/core`.

### Testing

Integration test: `.github/workflows/test.yml`

- Runs only when commit message contains `!test`
- Uses `fantasyflip/k8s-copy-test` (infra) and `fantasyflip/nuxt-k8s-template` (source)
- **Currently broken:** the repo has no `GH_TOKEN` secret, `fantasyflip/nuxt-k8s-template` does not exist, and the required `gh-email` input is missing. The last run (v1.3.0) failed before doing any work

---

## What not to do

- Do not add Kubernetes apply logic here — that belongs in k8s-receive-apply
- Do not remove or rename `[CI]`, `[N=...]`, or `[H=...]` tags without updating receive-apply
- Do not change `namespace/` path structure without updating receive-apply's file pattern
- Do not convert `deployment.json` to YAML — receive-apply and this action expect JSON for deployments
