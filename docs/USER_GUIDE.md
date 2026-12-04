# PSAP Control Center — User Guide

## Accessing the Application

Open the Control Center in your browser:

**Production (OCP)**: Obtain the environment-specific route from your
administrator or with `oc get route psap-control-center -n <namespace>`.

**Local development**: http://localhost:3000

You can browse everything without signing in. To make changes (add clusters, create reservations, etc.), click **Sign In** in the top-right corner.

## Signing In

1. Click **Sign In** in the header and choose Google when SSO is configured.
2. Sign in with your permitted Google Workspace account.
3. If your deployment enables local login, its username/password option is also
   available for local or fallback accounts.

Sessions last eight hours by default and use an HttpOnly cookie.

### Link GitHub and Slack for job traceability

After Google sign-in, open **Settings → Connected accounts** and select
**Link GitHub** or **Link Slack**. Complete the provider's authorization, then
check the linked identity shown in Settings. These connections belong to your
Google SSO user and do not replace your Google sign-in or name.

Jobs matching your recorded requester or a linked identity display your Google
full name and appear under **My jobs**, including jobs started outside Control
Center. Unmatched jobs retain the Forge-provided owner. Slack matching uses the
workspace/member ID, not a human display name. Linking does not add permissions.
Use **Reconnect** to refresh an identity or **Disconnect** to remove its link.

A disabled button means an administrator must configure that provider. The Slack
notification webhook does not enable Slack account linking. See the
[SSO and account-linking setup guide](ACCOUNT_OAUTH.md) for provider registration,
local testing, supported owner formats, and troubleshooting.

## Dashboard

The Dashboard gives you an overview of:

- **Cluster stats** — total clusters, healthy count, total GPUs, active reservations
- **Active Reservations** — currently in-use clusters with user details, reservation type, and time window
- **Upcoming Reservations** — scheduled for the next 7 days
- **Past Reservations** — completed and cancelled from the last 30 days
- **Hearth GPU Inventory** — GPU types and counts from connected Hearth clusters (if configured)

## Managing Clusters

### Adding a Cluster

1. Go to **Clusters** in the sidebar
2. Click **Add Cluster**
3. Enter a **name** and optional **description**
4. Choose one of two connection methods:

**Kubeconfig Upload:**
- Select the **Kubeconfig File** tab
- Drag and drop your kubeconfig file or click to browse
- The file is validated before saving

**Kubeadmin Credentials:**
- Select the **Kubeadmin Login** tab
- Enter the **API server URL** (e.g., `https://api.cluster.example.com:6443`)
- Enter the **username** (usually `kubeadmin`) and **password**
- The system authenticates via OAuth and creates a service account for persistent access

5. Click **Add Cluster**

The cluster appears in the grid with a health status check running automatically.

### Viewing Cluster Details

Click any cluster card to see:

- **Topology** — visual map of control plane, worker, and infrastructure nodes with GPU details
- **OCP Details** — OpenShift version, platform, network type, ingress domain, available updates
- **Operators** — installed OLM operators and their status
- **Workloads** — running pods and deployments across all namespaces
- **Currently Reserved** — list of active reservations with user, type, GPU count, enforcement namespace, and status

Click any node in the topology view to see detailed specs (CPU, memory, GPU type, OS, kubelet version, IPs).

### Refreshing Cluster Status

On the cluster detail page, click **Refresh** to pull live data from the Kubernetes API. Status also auto-refreshes every 60 seconds.

### Removing a Cluster

1. Go to **Clusters**
2. Click the trash icon on the cluster card
3. Confirm the deletion

This does **not** affect the actual cluster — it only removes it from the Control Center. Any active or scheduled reservations for that cluster are automatically cancelled with a note.

## Managing Reservations

### Reservation Types

You can reserve resources in two ways:

| Type | Description |
| ---- | ----------- |
| **Full Cluster** | Exclusive access to the entire cluster. No other reservations can overlap. |
| **Specific GPUs** | Reserve a number of GPUs on a cluster. Multiple GPU reservations can coexist as long as total demand doesn't exceed capacity. |

### Creating a Reservation

1. Go to **Tools → Reservations** in the sidebar
2. Click **New Reservation**
3. Fill in:
   - **Cluster** — select from the dropdown
   - **Reservation Type** — toggle between "Full Cluster" and "Specific GPUs"
   - If "Specific GPUs": enter the **Number of GPUs** you need. After selecting a cluster, the form shows live GPU availability (total, allocated, free) and per-type breakdowns.
   - **Title** — what you're doing (e.g., "vLLM benchmark run")
   - **Your Name**
   - **Team** (optional)
   - **Start Time** and **End Time**
   - **Purpose** (optional — testing, development, demo, etc.)
4. Click **Create Reservation**

Conflict detection is type-aware:
- A full-cluster reservation blocks all other reservations during that time.
- GPU reservations coexist unless the total GPU count exceeds the cluster's capacity.
- GPU reservations conflict with any overlapping full-cluster reservation.

### GPU Namespace Enforcement

> **Note:** Enforcement namespaces are created only for **GPU reservations**, not full-cluster reservations.

When a GPU reservation becomes active, the system automatically:

1. Creates an isolated Kubernetes namespace (e.g., `psap-res-a1b2c3d4`)
2. Applies a `ResourceQuota` limiting GPU usage to the reserved count
3. If the cluster supports DRA (Dynamic Resource Allocation), creates a `ResourceClaimTemplate` for the reserved GPUs

If a GPU reservation's start time is already in the past at creation, the namespace is provisioned immediately. For future reservations, the background task provisions the namespace when the reservation transitions to active (within ~30 seconds of the start time).

The assigned namespace and its enforcement status (`provisioned`, `error`, `cleaned`) appear in the reservation details. Users should deploy their workloads to this namespace to use their reserved GPUs. When the reservation completes, is cancelled, or is deleted, the namespace is automatically cleaned up.

**Important:** The GPU availability shown in the reservation form reflects *live cluster utilization* (actual pods/claims using GPUs). Conflict detection at booking time uses *scheduled reservation totals*. These values may differ — a cluster can show free GPUs while being fully reserved for a future window.

### GPU Allocation Display

Clusters that have GPUs show allocation details in several places:
- **Cluster Detail page** — GPU Allocation card with total/allocated/free breakdown per GPU type, DRA status
- **Dashboard** — fleet-level GPU reservation summary
- **Reservation form** — live availability when creating GPU reservations
- **Reservation tables** — type badge (Cluster/GPU) with GPU count on active and upcoming reservations

### Editing a Reservation

> **Planned feature** — inline editing of reservation details (time, GPU count,
> type) is not yet available in the UI. To change a reservation, cancel the
> existing one and create a new reservation with the updated parameters.

### Cancelling vs Deleting a Reservation

| Action | Available on | Behaviour |
|--------|-------------|-----------|
| **Cancel** | Upcoming/scheduled reservations | Sets status to "Cancelled" with a timestamp and preserves the record for history. Enforcement namespaces are cleaned up immediately. |
| **Delete** | Active, upcoming, and past reservations | Permanently removes the reservation record. Also cleans up any enforcement namespace immediately. |

> **Note:** Active reservations can only be removed via **Delete** (the Cancel button is not shown for active reservations). Delete removes the record entirely. If you need to end an active reservation early while preserving history, you can use the API directly: `POST /api/v1/reservations/{id}/cancel`.

To cancel or delete:
1. Find the reservation in the appropriate list
2. Click the **Cancel** or **Delete** button
3. Confirm the action

### Reservation Statuses

| Status    | Meaning |
| --------- | ------- |
| Scheduled | Reserved for a future time |
| Active    | Currently in use (start time has passed, end time hasn't) |
| Completed | End time has passed |
| Cancelled | Manually cancelled or auto-cancelled (cluster removed) |

Status transitions happen automatically in the background every 30 seconds. The enforcement reconciler also runs on the same cycle to provision namespaces for newly active GPU reservations and clean up completed ones.

## Calendar

### Reservations Page Calendar

The mini weekly calendar at the top of the Reservations page shows hourly slots from 6 AM to 10 PM. Each cluster's reservations are color-coded. Overlapping reservations on different clusters show split views with count badges.

### Full Calendar Page

Go to **Tools → Calendar** in the sidebar for month, week, or day views. Use the **cluster filter** dropdown to show reservations for specific clusters.

Reservation colors match their cluster's assigned color for easy identification.

## Testing

The development Testing workspace submits and monitors jobs managed by Fournos
on the connected management cluster. Read-only views are available without
signing in; submission and scheduling require a signed-in account, while
destructive actions require an administrator.

### Live Jobs

The **Live Jobs** tab shows active `FournosJob` resources, newest first. Filter
by project, cluster, or status and use the column headers to change the sort.
The list refreshes automatically every five seconds.

Select a job to view its pipeline stages, Tekton task state, pods, Kubernetes
events, and streaming pod logs. Administrators can cancel a live job.

### History

The **History** tab shows completed jobs archived in the Control Center
database. Filters support project, cluster, status, and a local date/time
window; results are paginated and newest first by default.

Select an archived job to inspect its saved stage snapshots, events, duration,
artifact links, and MLflow link when available. Administrators may rerun a job
or permanently delete its archived record.

Anyone viewing a live or archived job with an MLflow run can select
**Explore files** beside **Open in MLflow**, even when signed out. Open a
folder to browse its contents, use the breadcrumb to go back, and select
a file for a text preview (up to 64 KiB). Use **Open in MLflow** for larger
or binary files.

### Submitting a Job

1. Open **Testing** and select **Submit Job**.
2. Choose a Forge project, pipeline, and target cluster.
3. Complete the project-specific fields loaded from the Forge
   `ui/submit.yaml` schema. Depending on that schema, the form may include an
   owner, priority, pull-request SHA, presets, configuration overrides, GPU
   requirements, or exclusive-lock controls.
4. Optionally select or create reusable run groups for an experiment, workload
   family, campaign/cycle, or cohort. Group keys and types remain stable while
   display names may evolve; archived groups remain visible on historical runs
   but cannot be selected for new submissions.
5. Review the generated YAML.
6. Choose one of the available launch modes:
   - **Run now** for an immediate standard or matrix submission.
   - **Defer** to select a future calendar slot.
   - **Recurring** to provide a cron schedule for repeated runs.
7. Submit the job.

The custom non-Forge job option is a placeholder and is not yet available.

### Schedules and Cluster Locks

The **Schedules/Locks** tab has two views:

- **Recurring Jobs** lists recurring parents and links to their archived child
  runs. Administrators can trigger an off-cycle run or delete a schedule.
- **Cluster Locks** lists immediate and scheduled exclusive locks. A signed-in
  user can create a finite or indefinite lock; an administrator can release it.

The cluster scheduling overview combines current jobs, recurring jobs, and
locks so a user can assess availability before submitting or scheduling work.

## Results

Open **Results → RHAIIS analysis reports** and sign in to search published
reports by model, version, or Forge job. Select **Open report** to read the
analysis and its notes. Existing links from Forge notifications still open the
same report.

The catalog updates when report availability changes and keeps your current
filters and page. Returning after a disconnect loads the latest catalog. You
can also select **Filters → Refresh reports** at any time.

## Hearth Integration

Hearth provides GPU inventory discovery from a management cluster running the Hearth operator.

### Connecting Hearth

1. Click the **Hearth** indicator in the sidebar (or the connect prompt on the Dashboard)
2. Choose either:
   - **Kubeconfig** — upload a kubeconfig for the Hearth/Fournos management cluster
   - **OpenShift Login** — enter the cluster API URL and a specific user's username and password
3. Once connected, GPU inventory appears on the Dashboard and cluster detail pages

With OpenShift Login, the password is exchanged for that user's OAuth token
and is not stored. Control Center keeps the user's existing permissions; it
does not create or switch to a service account. The user must already be able
to read the required Hearth and Fournos resources, and an expired OAuth token
requires reconnecting.

To replace an existing management-cluster connection, click **Change** on the
Hearth sidebar card or click the Hearth status indicator in the top bar. Enter
the complete replacement login or upload a new kubeconfig; saved passwords are
never displayed because they are not stored.

### What Hearth Shows

- **Dashboard** — table of all Hearth-discovered clusters with GPU types and counts
- **Cluster Detail** — if a cluster name matches a Hearth cluster, you'll see its lock status, GPU hardware, and kubeconfig validity

### Disconnecting Hearth

Click the Hearth indicator in the sidebar and choose **Disconnect**. This removes the management cluster kubeconfig. Cluster data in the Control Center is not affected.

## Tips

- **Colors are automatic** — each cluster gets a unique color from a palette. Reservations inherit their cluster's color.
- **Bookmarks** — cluster detail pages have stable URLs (`/clusters/{id}`), so you can bookmark frequently used clusters.
- **API docs** — developers can access the full API at `/docs` (Swagger UI) for scripting or automation.
- **View-only by default** — share the URL with anyone on the team. They can browse without needing credentials.
