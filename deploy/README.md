# Deploying PSAP Control Center on OpenShift

This guide deploys the PSAP Control Center on an OpenShift (OCP) cluster
using container images hosted on [Quay.io](https://quay.io).

## Prerequisites

- `oc` CLI installed
- `podman` installed (for building and pushing images)
- Node.js and `npm` installed (for building frontend static assets)
- Credentials for the target OpenShift cluster
- A Quay.io account with push access to your organization

## Image Registry

Create two repositories under your Quay.io organization:

| Image | Repository |
| ----- | ---------- |
| Backend  | `quay.io/<your-org>/psap-control-center-backend` |
| Frontend | `quay.io/<your-org>/psap-control-center-frontend` |

Set both to **public** so the cluster can pull without an image pull secret.
If you prefer private repos, create a pull secret on the cluster and link it
to the `default` service account in the project namespace.

## Naming Convention

All OpenShift resources use the `psap-control-center-*` prefix:

| Resource    | Name                                |
| ----------- | ----------------------------------- |
| Namespace   | `psap-control-center`               |
| Secrets     | `psap-control-center-admin`         |
|             | `psap-control-center-config`        |
| PVCs        | `psap-control-center-data`          |
|             | `psap-control-center-kubeconfigs`   |
| Deployments | `psap-control-center-backend`       |
|             | `psap-control-center-frontend`      |
| Services    | `psap-control-center-backend`       |
|             | `psap-control-center-frontend`      |
| Route       | `psap-control-center`               |

## Deployment Steps

### 1. Log in to the cluster

```bash
oc login <cluster-api-url> --username=<user> --password=<pass>
```

### 2. Build and push images to Quay.io

Set your Quay organization (used throughout the remaining steps):

```bash
export QUAY_ORG=<your-org>
```

Log in to Quay.io:

```bash
podman login quay.io
```

Build both images for linux/amd64 and push:

```bash
# Backend
podman build --platform linux/amd64 \
  -t quay.io/${QUAY_ORG}/psap-control-center-backend:latest ./backend
podman push quay.io/${QUAY_ORG}/psap-control-center-backend:latest

# Frontend — build static assets locally, then package into the Nginx image
cd frontend && npm ci && npm run build && cd ..
podman build --platform linux/amd64 \
  -t quay.io/${QUAY_ORG}/psap-control-center-frontend:latest \
  -f - ./frontend <<'DOCKERFILE'
FROM nginxinc/nginx-unprivileged:alpine
COPY dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080
CMD ["nginx", "-g", "daemon off;"]
DOCKERFILE
podman push quay.io/${QUAY_ORG}/psap-control-center-frontend:latest
```

> **Note:** The frontend is built locally (not inside the container) to avoid
> QEMU emulation issues when cross-compiling Node.js on Apple Silicon. If you
> are building on an x86_64 host, you can omit `--platform linux/amd64` and
> use the standard multi-stage `frontend/Dockerfile` directly.

Set any `VITE_*_URL` sidebar destinations in the build environment before
running `npm run build`. Unset destinations are hidden from the sidebar. These
values are baked into the static frontend image; each environment needs a build
with its own configured URLs. `FOURNOS_DEFAULT_JOB_TTL` defaults to `12h`
after completion for single jobs and each job in a CPT batch. An empty
value delegates retention to the Fournos operator. Job priority defaults
to `manual` for both single jobs and CPT submissions.

For production and versioned frontend images, set the sidebar destinations
under **Settings → Secrets and variables → Actions → Variables** in GitHub.
Use `VITE_PERFORMANCE_DASHBOARD_PRODUCTION_URL` and
`VITE_PERFORMANCE_DASHBOARD_STAGING_URL` for Performance Dashboard, and
`VITE_PSAP_REPORT_HUB_URL`, `VITE_CONFIGIQ_URL`, and `VITE_SERVIT_STUDIO_URL`
for Tools. Changes take effect on the next frontend build.

### 3. Create the namespace

```bash
oc new-project psap-control-center
```

### 4. Configure runtime settings

Provision authentication, database, and application settings through the
organization's approved runtime secret-management process. Credential values,
creation commands, and rotation procedures are intentionally excluded from
this repository. The Google OAuth redirect URI must exactly match an authorized
redirect URI configured for its web client.

To enable **Results → RHAIIS analysis reports**, set `RHAIIS_REPORTS_S3_BUCKET=psap-dashboard-data`
and `RHAIIS_REPORTS_S3_REGION=us-east-1`. Give the backend an AWS SDK credential
chain with `s3:ListBucket` restricted to the `reports/rhaiis/` prefix and
`s3:GetObject` on its objects. The backend indexes that prefix on startup, on
completion of analysis-enabled jobs, and every `RHAIIS_REPORTS_SYNC_SECONDS`
(60 by default) to catch late uploads and older HTML. In PostgreSQL deployments,
each API process uses one dedicated connection for `LISTEN/NOTIFY`. An advisory
lock elects one scanner per database and bucket. All replicas serve report
status from the shared catalog. The SQLite development stack uses a single process.
The frontend proxy passes the catalog event stream through without buffering.
Set Forge's `rhaiis.s3.report_viewer_url` to this Control Center's HTTPS base URL
to include authenticated report links in new analysis notifications.

### 5. Create persistent volume claims

```bash
oc apply -f deploy/pvcs.yaml
```

Edit `deploy/pvcs.yaml` before applying if your cluster uses a non-default
storage class (e.g. `ocs-storagecluster-cephfs`).

### 6. Deploy the backend

```bash
oc create deployment psap-control-center-backend \
  --image=quay.io/${QUAY_ORG}/psap-control-center-backend:latest

oc set env deployment/psap-control-center-backend \
  --from=secret/psap-control-center-admin
oc set env deployment/psap-control-center-backend \
  --from=secret/psap-control-center-config
oc set env deployment/psap-control-center-backend \
  KUBECONFIG_STORAGE_PATH=/app/kubeconfigs

oc set volume deployment/psap-control-center-backend \
  --add --name=data --mount-path=/app/data \
  --claim-name=psap-control-center-data
oc set volume deployment/psap-control-center-backend \
  --add --name=kubeconfigs --mount-path=/app/kubeconfigs \
  --claim-name=psap-control-center-kubeconfigs

# Both backend volumes are ReadWriteOnce. Recreate prevents a rolling update
# from blocking while the replacement pod tries to attach volumes still in use.
oc patch deployment psap-control-center-backend --type=merge \
  -p '{"spec":{"strategy":{"type":"Recreate","rollingUpdate":null}}}'

oc expose deployment psap-control-center-backend --port=8000
```

### 7. Deploy the frontend

```bash
oc create deployment psap-control-center-frontend \
  --image=quay.io/${QUAY_ORG}/psap-control-center-frontend:latest

oc expose deployment psap-control-center-frontend --port=8080
```

### 8. Create the route

```bash
APPS_DOMAIN=$(oc get ingresses.config/cluster -o jsonpath='{.spec.domain}' 2>/dev/null)

oc create route edge psap-control-center \
  --service=psap-control-center-frontend \
  --hostname=control-center.${APPS_DOMAIN}
```

If you lack permissions for `ingresses.config`, find the apps domain from
an existing route or from the cluster console URL and substitute manually:

```bash
oc create route edge psap-control-center \
  --service=psap-control-center-frontend \
  --hostname=control-center.<apps-domain>
```

### 9. Verify

```bash
oc get pods
oc get route psap-control-center
curl -k https://control-center.<apps-domain>/api/v1/health
```

## Google SSO and account linking

Follow the [SSO and account-linking setup guide](../docs/ACCOUNT_OAUTH.md) to
register Google, GitHub and Slack applications against the HTTPS frontend Route,
load their credentials from a backend Secret, and verify job attribution. Slack
requires its own OAuth app credentials; the notification webhook is separate.

## Hearth/Management-Cluster Permissions

The Hearth connection is also the Kubernetes connection used by the Testing
tab. Control Center uses the identity from the uploaded management-cluster
kubeconfig or from the OpenShift username/password login; it does not replace
that identity with the Control Center pod's service account and does not
elevate its permissions.

Before connecting Hearth, ensure that identity has the required permissions in
the configured namespaces:

- In `HEARTH_NAMESPACE` (default: `hearth`), read access to
  `fournosclusters.fournos.dev`.
- In `FOURNOS_NAMESPACE` (default: `psap-automation`), read access to
  `fournosjobs.fournos.dev`, `pipelineruns.tekton.dev`,
  `taskruns.tekton.dev`, Pods, and the Pod log subresource.
- Set `FOURNOS_NAMESPACE` to the same value configured on the Fournos UI
  deployment; the Control Center watcher archives jobs from this namespace.
- Testing actions additionally require the corresponding `create`, `patch`, or
  `delete` permission on `fournosjobs.fournos.dev`.
- RHAIIS inference-server logs and the llm-d installed RHOAI version check use
  `get` access to the workload kubeconfig Secret `kubeconfig-<cluster>` in
  `TARGET_CLUSTER_SECRETS_NAMESPACE` (default: `psap-secrets`). An authenticated
  llm-d submitter receives only the installed operator version and lookup
  status. Log access remains restricted to the requester or an administrator
  while the RHAIIS job is in its test step.
- The llm-d check reads `clusterserviceversions.operators.coreos.com` in the
  workload cluster's `redhat-ods-operator` namespace. If the kubeconfig cannot
  list those objects, the form shows that the version is unavailable.

Use the same kubeconfig that will be supplied to Control Center to verify the
timeline permissions:

```bash
oc --kubeconfig=<management-kubeconfig> auth can-i get taskruns.tekton.dev \
  -n <fournos-namespace>
oc --kubeconfig=<management-kubeconfig> auth can-i list taskruns.tekton.dev \
  -n <fournos-namespace>
oc --kubeconfig=<management-kubeconfig> auth can-i watch taskruns.tekton.dev \
  -n <fournos-namespace>
```

If an existing Fournos user has all other required permissions but lacks
TaskRun read access, a management-cluster RBAC administrator can apply this
least-privilege grant. Replace the namespace and subject with the values used
by that deployment:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: psap-control-center-taskrun-reader
  namespace: <fournos-namespace>
rules:
  - apiGroups: ["tekton.dev"]
    resources: ["taskruns"]
    verbs: ["get", "list", "watch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: psap-control-center-taskrun-reader
  namespace: <fournos-namespace>
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: psap-control-center-taskrun-reader
subjects:
  - apiGroup: rbac.authorization.k8s.io
    kind: User
    name: <management-cluster-user>
```

Without TaskRun read access, the Pods view may still show accurate status while
the Pipeline Timeline remains `Pending` for active runs or `UNKNOWN` for
terminal runs. Control Center also cannot preserve durable stage snapshots in
that state. The connected user usually cannot grant this permission to itself;
the Role and RoleBinding must be created by an appropriately authorized
management-cluster user.

For inference-server logs and the RHOAI version check, grant only `get` on the specific kubeconfig Secrets
the Control Center should be allowed to use. Replace the example names and
subject with the target clusters and management-cluster identity configured in
Control Center. No `list` permission is needed:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: psap-control-center-target-kubeconfig-reader
  namespace: psap-secrets
rules:
  - apiGroups: [""]
    resources: ["secrets"]
    resourceNames: ["kubeconfig-hera", "kubeconfig-mi355x"]
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: psap-control-center-target-kubeconfig-reader
  namespace: psap-secrets
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: psap-control-center-target-kubeconfig-reader
subjects:
  - apiGroup: rbac.authorization.k8s.io
    kind: User
    name: <management-cluster-user>
```

This permission is separate from permissions on each target cluster. The
credentials stored in each Secret must themselves have the minimum KServe
InferenceService and Pod/log read access required for the selected cluster.

## CI/CD: Automatic Build & Deploy

The repository includes GitHub Actions workflows and OCP manifests for
fully automatic build-and-deploy on every push. Two environments are
supported side-by-side on the same cluster:

| Environment | Branch | Image Tag | OCP Namespace | Route Prefix | Banner |
|-------------|--------|-----------|---------------|--------------|--------|
| **Production** | `main` | `:latest` | `psap-control-center` | `control-center` | None |
| **Development** | `development` | `:dev` | `psap-control-center-dev` | `dev-control-center` | "DEVELOPMENT" |

### How it works

1. **Push to branch** → GitHub Actions builds frontend + backend images and
   pushes them to Quay.io with the appropriate tag.
2. **OCP CronJob** (runs every 2 minutes) polls Quay for new image digests.
   When a change is detected, it triggers `kubectl rollout restart` for the
   corresponding deployment. The last successfully deployed digest is kept in
   the `psap-control-center.io/image-digest` Deployment annotation so it
   persists across the CronJob's short-lived pods.
3. **Total time from push to live:** ~4–6 minutes.

### GitHub Actions workflows

| File | Trigger | Images |
|------|---------|--------|
| `.github/workflows/prod-deploy.yml` | Push to `main` | `:latest` |
| `.github/workflows/dev-deploy.yml` | Push to `development` | `:dev` (with DEVELOPMENT banner) |

Both workflows use the same Quay credentials stored as GitHub repository
secrets:

- `QUAY_CONTROL_CENTER_USERNAME`
- `QUAY_CONTROL_CENTER_PASSWORD`

### Setting up the OCP image updater

The image updater runs inside OCP and requires no external cluster access
from GitHub Actions. Apply the manifests in order:

```bash
# 1. ServiceAccount + RBAC
oc apply -n <namespace> -f deploy/ocp/image-updater-sa.yaml

# 2. Updater script
oc apply -n <namespace> -f deploy/ocp/image-updater-script.yaml

# 3. CronJob (edit IMAGE_TAG and proxy settings first if needed)
oc apply -n <namespace> -f deploy/ocp/image-updater-cronjob.yaml
```

**Before applying the CronJob**, edit `deploy/ocp/image-updater-cronjob.yaml`:

- Pin the updater container to the CLI image referenced by the target
  cluster. Refresh this digest after an OpenShift upgrade:

  ```bash
  oc get imagestream cli -n openshift \
    -o jsonpath='{.status.tags[?(@.tag=="latest")].items[0].dockerImageReference}{"\n"}'
  ```

  Use the returned immutable reference for the updater container. Do not use
  `registry.redhat.io/openshift4/ose-cli:latest`; that repository requires an
  explicit version or digest.
- Set `IMAGE_TAG` to `latest` (prod) or `dev` (dev).
- Adjust `HTTPS_PROXY` / `NO_PROXY` for your cluster's network, or remove
  them entirely if no proxy is needed.

### Verifying the updater

```bash
# Check CronJob status
oc get cronjob image-updater -n <namespace>

# Confirm the persistent digest recorded for each deployment
oc get deployment -n <namespace> \
  -o custom-columns=NAME:.metadata.name,DIGEST:.metadata.annotations.psap-control-center\\.io/image-digest

# View the latest job's logs
oc logs -n <namespace> job/$(oc get jobs -n <namespace> \
  --sort-by=.metadata.creationTimestamp -o name | tail -1 | cut -d/ -f2)
```

### Setting up a dev namespace from scratch

```bash
# Create namespace
oc new-project psap-control-center-dev

# Copy secrets from prod (or create fresh ones)
oc get secret psap-control-center-admin -n psap-control-center -o json \
  | jq '.metadata.namespace = "psap-control-center-dev" | del(.metadata.uid,.metadata.resourceVersion,.metadata.creationTimestamp)' \
  | oc apply -f -
oc get secret psap-control-center-config -n psap-control-center -o json \
  | jq '.metadata.namespace = "psap-control-center-dev" | del(.metadata.uid,.metadata.resourceVersion,.metadata.creationTimestamp)' \
  | oc apply -f -

# Apply PVCs, deploy PostgreSQL, backend, frontend (same as prod steps above
# but using :dev image tags and the dev namespace)

# Apply image updater with IMAGE_TAG=dev
oc apply -n psap-control-center-dev -f deploy/ocp/image-updater-sa.yaml
oc apply -n psap-control-center-dev -f deploy/ocp/image-updater-script.yaml
# Edit IMAGE_TAG to "dev" in the CronJob, then:
oc apply -n psap-control-center-dev -f deploy/ocp/image-updater-cronjob.yaml

# Create route with dev prefix
oc create route edge psap-control-center-dev \
  --service=psap-control-center-frontend \
  --hostname=dev-control-center.<apps-domain>
```

## Manual Rebuilding (without CI/CD)

If you need to build and deploy manually (e.g. no GitHub Actions access):

```bash
# Backend
podman build --platform linux/amd64 \
  -t quay.io/${QUAY_ORG}/psap-control-center-backend:latest ./backend
podman push quay.io/${QUAY_ORG}/psap-control-center-backend:latest
oc rollout restart deployment/psap-control-center-backend

# Frontend
cd frontend && npm run build && cd ..
podman build --platform linux/amd64 \
  -t quay.io/${QUAY_ORG}/psap-control-center-frontend:latest \
  -f - ./frontend <<'DOCKERFILE'
FROM nginxinc/nginx-unprivileged:alpine
COPY dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080
CMD ["nginx", "-g", "daemon off;"]
DOCKERFILE
podman push quay.io/${QUAY_ORG}/psap-control-center-frontend:latest
oc rollout restart deployment/psap-control-center-frontend
```

## Authentication

Authentication uses HttpOnly session cookies (JWT) and supports Google
Workspace SSO plus optional local break-glass accounts. Administrator-only
operations are enforced by the backend. Selected read-only APIs, including
Testing run history and pod logs, intentionally remain accessible without
authentication.

Sessions expire after eight hours by default (configurable via `ACCESS_TOKEN_EXPIRE_MINUTES`).

## Teardown

```bash
oc delete project psap-control-center
```

This removes all resources in the namespace.
