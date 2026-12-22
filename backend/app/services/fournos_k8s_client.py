"""Kubernetes client for FournosJob, PipelineRun, and Pod operations.

Ported from fournos-ui k8s_client.py — adapted for PSAP Control Center's
async FastAPI backend. Reuses the Hearth kubeconfig when available.
"""

from __future__ import annotations

import codecs
import logging
import os
import re
import threading
from collections.abc import Generator
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import urlsplit

from kubernetes import client, watch
from kubernetes.client.rest import ApiException

from app.core.config import settings
from app.core.kubernetes import management_configuration
from app.services.failure_details import (
    is_infrastructure_reason,
    normalize_reason,
    outcome_for_status,
)

logger = logging.getLogger(__name__)

_api_client: Optional[client.ApiClient] = None
_custom_api: Optional[client.CustomObjectsApi] = None
_core_api: Optional[client.CoreV1Api] = None
_lock = threading.Lock()

# Native Fournos recurring-job / trigger-now constants — mirrors
# fournos/fournos/core/constants.py exactly, so the Control Center speaks
# the operator's own vocabulary instead of a bespoke scheduling mechanism.
LABEL_RECURRING_PARENT = "fournos.dev/recurring-parent"
ANNOTATION_TRIGGER_NOW = "fournos.dev/trigger-now"

HEARTH_KUBECONFIG_FILENAME = "hearth-management.kubeconfig"


class TaskRunLookupError(RuntimeError):
    """A TaskRun lookup failed for a reason other than not-found."""

    def __init__(self, name: str, status: Optional[int], reason: str):
        self.name = name
        self.status = status
        self.reason = reason
        super().__init__(
            f"TaskRun {name} lookup failed ({status or 'unknown'}): {reason}"
        )


def _saved_hearth_kubeconfig() -> Optional[str]:
    """Return the on-disk Hearth kubeconfig uploaded via the UI, if it exists."""
    path = os.path.join(settings.KUBECONFIG_STORAGE_PATH, HEARTH_KUBECONFIG_FILENAME)
    return path if os.path.isfile(path) else None


def _ensure_loaded() -> None:
    """Load kubeconfig once (thread-safe)."""
    global _api_client, _custom_api, _core_api
    if not settings.HEARTH_ENABLED:
        return
    if _custom_api is not None:
        return
    with _lock:
        if _custom_api is not None:
            return
        kube_path = settings.HEARTH_KUBECONFIG_PATH or _saved_hearth_kubeconfig()
        try:
            configuration = management_configuration(kube_path)
        except Exception:
            logger.warning("K8s config not available — fournos running in offline mode")
            return

        timeout = settings.FOURNOS_K8S_TIMEOUT
        configuration.verify_ssl = False
        configuration.connect_timeout = timeout
        configuration.read_timeout = timeout
        _api_client = client.ApiClient(configuration=configuration)
        _custom_api = client.CustomObjectsApi(_api_client)
        _core_api = client.CoreV1Api(_api_client)
        logger.info("Fournos K8s client initialised (timeout=%ds)", timeout)


def reset() -> None:
    """Drop cached K8s clients so the next call re-reads the kubeconfig."""
    global _api_client, _custom_api, _core_api
    with _lock:
        _api_client = _custom_api = _core_api = None


def is_connected() -> bool:
    if not settings.HEARTH_ENABLED:
        return False
    _ensure_loaded()
    return _custom_api is not None


def get_secret(name: str, namespace: str) -> Optional[dict]:
    """Read a management-cluster Secret, e.g. a target-cluster kubeconfig."""
    _ensure_loaded()
    if _core_api is None:
        raise RuntimeError("Kubernetes client not available")
    return _read_secret(_core_api, name, namespace)


def get_verified_secret(name: str, namespace: str) -> Optional[dict]:
    """Read a management-cluster Secret over verified HTTPS."""
    if not settings.HEARTH_ENABLED:
        raise RuntimeError("Kubernetes client not available")

    kube_path = settings.HEARTH_KUBECONFIG_PATH or _saved_hearth_kubeconfig()
    try:
        configuration = management_configuration(kube_path)
        if urlsplit(configuration.host).scheme != "https":
            raise ValueError("Kubernetes API URL must use HTTPS")
    except Exception as exc:
        raise RuntimeError("Verified management-cluster connection is not configured") from exc

    configuration.verify_ssl = True
    with client.ApiClient(configuration=configuration) as api:
        return _read_secret(
            client.CoreV1Api(api), name, namespace, _request_timeout=settings.FOURNOS_K8S_TIMEOUT
        )


def _read_secret(core_api: client.CoreV1Api, name: str, namespace: str, **kwargs) -> Optional[dict]:
    try:
        secret = core_api.read_namespaced_secret(name=name, namespace=namespace, **kwargs)
        return secret.to_dict()
    except ApiException as exc:
        if exc.status == 404:
            return None
        logger.error("Failed to read Secret %s/%s: %s", namespace, name, exc.reason)
        raise


# -- FournosJob CRUD --

def list_fournos_jobs(namespace: Optional[str] = None, *, raise_on_error: bool = False) -> list:
    _ensure_loaded()
    if _custom_api is None:
        if raise_on_error:
            raise RuntimeError("Kubernetes custom-object client is not configured")
        return []
    ns = namespace or settings.FOURNOS_NAMESPACE
    try:
        result = _custom_api.list_namespaced_custom_object(
            group=settings.FOURNOS_API_GROUP,
            version=settings.FOURNOS_API_VERSION,
            namespace=ns,
            plural=settings.FOURNOS_JOB_PLURAL,
        )
        return result.get("items", [])
    except ApiException as exc:
        logger.error("Failed to list FournosJobs: %s", exc.reason)
        if raise_on_error:
            raise
        return []


def get_fournos_job(name: str, namespace: Optional[str] = None) -> Optional[dict]:
    _ensure_loaded()
    if _custom_api is None:
        return None
    ns = namespace or settings.FOURNOS_NAMESPACE
    try:
        return _custom_api.get_namespaced_custom_object(
            group=settings.FOURNOS_API_GROUP,
            version=settings.FOURNOS_API_VERSION,
            namespace=ns,
            plural=settings.FOURNOS_JOB_PLURAL,
            name=name,
        )
    except ApiException as exc:
        if exc.status == 404:
            return None
        logger.error("Failed to get FournosJob %s: %s", name, exc.reason)
        return None


def create_fournos_job(body: dict, namespace: Optional[str] = None) -> dict:
    _ensure_loaded()
    if _custom_api is None:
        raise RuntimeError("Kubernetes client not available")
    ns = namespace or settings.FOURNOS_NAMESPACE
    return _custom_api.create_namespaced_custom_object(
        group=settings.FOURNOS_API_GROUP,
        version=settings.FOURNOS_API_VERSION,
        namespace=ns,
        plural=settings.FOURNOS_JOB_PLURAL,
        body=body,
    )


def patch_fournos_job(
    name: str, patch: dict, namespace: Optional[str] = None
) -> dict:
    _ensure_loaded()
    if _custom_api is None:
        raise RuntimeError("Kubernetes client not available")
    ns = namespace or settings.FOURNOS_NAMESPACE
    return _custom_api.patch_namespaced_custom_object(
        group=settings.FOURNOS_API_GROUP,
        version=settings.FOURNOS_API_VERSION,
        namespace=ns,
        plural=settings.FOURNOS_JOB_PLURAL,
        name=name,
        body=patch,
    )


def shutdown_fournos_job(
    name: str, value: str = "Stop", namespace: Optional[str] = None
) -> dict:
    return patch_fournos_job(name, {"spec": {"shutdown": value}}, namespace)


def delete_fournos_job(name: str, namespace: Optional[str] = None) -> None:
    _ensure_loaded()
    if _custom_api is None:
        raise RuntimeError("Kubernetes client not available")
    ns = namespace or settings.FOURNOS_NAMESPACE
    _custom_api.delete_namespaced_custom_object(
        group=settings.FOURNOS_API_GROUP,
        version=settings.FOURNOS_API_VERSION,
        namespace=ns,
        plural=settings.FOURNOS_JOB_PLURAL,
        name=name,
    )


def trigger_recurring_now(name: str, namespace: Optional[str] = None) -> dict:
    """Force an immediate off-cycle child run of a recurring FournosJob.

    Mirrors the operator's own trigger-now mechanism exactly (see
    fournos/fournos/handlers/lifecycle.py): annotate the parent job and the
    operator creates a child on its next reconcile tick (~5s), then resets
    the annotation to "false" itself.
    """
    return patch_fournos_job(
        name,
        {"metadata": {"annotations": {ANNOTATION_TRIGGER_NOW: "true"}}},
        namespace,
    )


def list_recurring_jobs(namespace: Optional[str] = None) -> list:
    """FournosJobs that are recurring templates (``spec.schedule`` set) —
    i.e. the parent, not the children it spawns on each tick.
    """
    return [
        j for j in list_fournos_jobs(namespace)
        if j.get("spec", {}).get("schedule")
    ]


def is_lock_only(spec: dict) -> bool:
    """Mirrors fournos/fournos/handlers/lifecycle.py::is_lock_only — a bare
    ``lockUntil`` is enough to imply a timed lock job without also setting
    ``lockOnly`` explicitly.
    """
    explicit = spec.get("lockOnly")
    if explicit is not None:
        return bool(explicit)
    return bool(spec.get("lockUntil"))


def is_cluster_lock(spec: dict) -> bool:
    """Only a lock instance holds quota. A recurring parent creates instances."""
    return not spec.get("schedule") and is_lock_only(spec)


def list_cluster_locks(
    namespace: Optional[str] = None, cluster: Optional[str] = None
) -> list:
    """FournosJobs that are sentinel cluster locks (``spec.lockOnly``, or a
    bare ``spec.lockUntil``) — active now or scheduled to start later via
    ``spec.scheduledStartTime``.
    """
    locks = [
        j for j in list_fournos_jobs(namespace)
        if is_cluster_lock(j.get("spec", {}))
    ]
    if cluster:
        locks = [j for j in locks if j.get("spec", {}).get("cluster") == cluster]
    return locks


def watch_fournos_jobs(
    namespace: Optional[str] = None,
    resource_version: str = "",
    timeout: int = 0,
) -> Generator:
    _ensure_loaded()
    if _custom_api is None:
        return
    ns = namespace or settings.FOURNOS_NAMESPACE
    w = watch.Watch()
    kwargs: dict = {
        "group": settings.FOURNOS_API_GROUP,
        "version": settings.FOURNOS_API_VERSION,
        "namespace": ns,
        "plural": settings.FOURNOS_JOB_PLURAL,
    }
    if resource_version:
        kwargs["resource_version"] = resource_version
    if timeout:
        kwargs["timeout_seconds"] = timeout
    try:
        yield from w.stream(
            _custom_api.list_namespaced_custom_object, **kwargs
        )
    except ApiException as exc:
        logger.warning("Watch stream ended: %s", exc.reason)
        raise


# -- Tekton PipelineRun / TaskRun --

def get_pipelinerun(name: str, namespace: Optional[str] = None) -> Optional[dict]:
    _ensure_loaded()
    if _custom_api is None:
        return None
    ns = namespace or settings.FOURNOS_NAMESPACE
    try:
        return _custom_api.get_namespaced_custom_object(
            group=settings.TEKTON_API_GROUP,
            version=settings.TEKTON_API_VERSION,
            namespace=ns,
            plural="pipelineruns",
            name=name,
        )
    except ApiException as exc:
        if exc.status == 404:
            return None
        logger.error("Failed to get PipelineRun %s: %s", name, exc.reason)
        return None


def list_pipelineruns_for_job(
    job_name: str, namespace: Optional[str] = None
) -> list:
    _ensure_loaded()
    if _custom_api is None:
        return []
    ns = namespace or settings.FOURNOS_NAMESPACE
    try:
        result = _custom_api.list_namespaced_custom_object(
            group=settings.TEKTON_API_GROUP,
            version=settings.TEKTON_API_VERSION,
            namespace=ns,
            plural="pipelineruns",
            label_selector=f"fournos.dev/job-name={job_name}",
        )
        return result.get("items", [])
    except ApiException as exc:
        logger.error(
            "Failed to list PipelineRuns for %s: %s", job_name, exc.reason
        )
        return []


def get_taskrun(name: str, namespace: Optional[str] = None) -> Optional[dict]:
    _ensure_loaded()
    if _custom_api is None:
        return None
    ns = namespace or settings.FOURNOS_NAMESPACE
    try:
        return _custom_api.get_namespaced_custom_object(
            group=settings.TEKTON_API_GROUP,
            version=settings.TEKTON_API_VERSION,
            namespace=ns,
            plural="taskruns",
            name=name,
        )
    except ApiException as exc:
        if exc.status == 404:
            return None
        logger.error("Failed to get TaskRun %s: %s", name, exc.reason)
        raise TaskRunLookupError(name, exc.status, exc.reason or "API error") from exc


def _phase_from_conditions(conditions: list) -> str:
    if not conditions:
        return "Pending"
    cond = conditions[0]
    reason = cond.get("reason", "")
    cond_status = cond.get("status", "")
    if reason == "Succeeded" and cond_status == "True":
        return "Succeeded"
    # Cancellation/skipping are also represented by a False condition, so
    # classify their specific reasons before the generic failure fallback.
    if reason in (
        "TaskRunCancelled",
        "PipelineRunCancelled",
        "Cancelled",
        "StoppedRunFinally",
        "CancelledRunFinally",
    ):
        return "Cancelled"
    if reason == "SkippingNoMatch":
        return "Skipped"
    if reason == "Failed" or cond_status == "False":
        return "Failed"
    if reason in ("Running", "Started"):
        return "Running"
    return "Pending"


def get_current_step_for_job(
    job_name: str, namespace: Optional[str] = None
) -> Optional[dict]:
    prs = list_pipelineruns_for_job(job_name, namespace)
    if not prs:
        return None
    child_refs = prs[0].get("status", {}).get("childReferences", [])
    for ref in child_refs:
        task_run_name = ref.get("name", "")
        tr = get_taskrun(task_run_name)
        if not tr:
            continue
        tr_status = tr.get("status", {})
        phase = _phase_from_conditions(tr_status.get("conditions", []))
        if phase == "Running":
            task_name = ref.get("pipelineTaskName", task_run_name)
            return {
                "name": task_name,
                "displayName": task_name.replace("-", " ").title(),
                "startTime": tr_status.get("startTime"),
            }
    return None


def extract_pipeline_stages(
    pipelinerun: dict, *, strict_lookup_errors: bool = False
) -> list:
    status = pipelinerun.get("status") or {}
    child_refs = status.get("childReferences") or []
    skipped_tasks = status.get("skippedTasks") or []
    pipeline_spec = status.get("pipelineSpec") or {}
    pipeline_phase = _phase_from_conditions(status.get("conditions", []))
    pipeline_terminal = pipeline_phase in ("Succeeded", "Failed", "Cancelled")

    finally_task_names = set()
    for task in pipeline_spec.get("finally", []):
        finally_task_names.add(task.get("name", ""))

    def _fetch_one(ref: dict) -> dict:
        task_name = ref.get(
            "pipelineTaskName", ref.get("name", "unknown")
        )
        task_run_name = ref.get("name", "")
        start_time = None
        completion_time = None
        task_phase = "Pending"
        outcome = ""
        reason = ""
        reason_code = ""
        reason_source = ""
        failed_step = ""
        exit_code = None

        lookup_error = None
        try:
            tr = get_taskrun(task_run_name)
        except TaskRunLookupError as exc:
            if strict_lookup_errors:
                raise
            tr = None
            lookup_error = exc
        if tr:
            tr_status = tr.get("status", {})
            start_time = tr_status.get("startTime")
            completion_time = tr_status.get("completionTime")
            task_phase = _phase_from_conditions(
                tr_status.get("conditions", [])
            )
            outcome = outcome_for_status(task_phase)
            conditions = tr_status.get("conditions") or []
            condition = conditions[0] if conditions else {}
            reason_code = condition.get("reason", "")
            reason = normalize_reason(condition.get("message"))
            reason_source = "tekton_condition" if reason or reason_code else ""

            if task_phase == "Failed":
                for step in tr_status.get("steps") or []:
                    terminated = (step.get("terminated") or {}) if isinstance(step, dict) else {}
                    step_exit_code = terminated.get("exitCode")
                    step_reason = terminated.get("reason", "")
                    if not terminated or (
                        step_exit_code in (None, 0) and step_reason in ("", "Completed")
                    ):
                        continue
                    failed_step = step.get("name", "")
                    exit_code = step_exit_code
                    reason_code = step_reason or reason_code
                    reason = normalize_reason(
                        terminated.get("message") or reason or step_reason
                    )
                    reason_source = "step_termination"
                    break

                if is_infrastructure_reason(
                    reason_code, condition.get("reason", "")
                ):
                    outcome = "infrastructure_error"
        elif lookup_error:
            task_phase = "Unknown"
            outcome = "unknown"
            if lookup_error.status in (401, 403):
                reason = "Control Center is not authorized to read this TaskRun."
                reason_code = "TASKRUN_ACCESS_DENIED"
            else:
                reason = (
                    "TaskRun status could not be read due to a Kubernetes "
                    "API error."
                )
                reason_code = "TASKRUN_LOOKUP_FAILED"
            reason_source = "tekton_api"
        elif pipeline_terminal:
            task_phase = "Unknown"
            outcome = "unknown"
            reason = "TaskRun details were unavailable after the pipeline terminated."
            reason_code = "TASKRUN_UNAVAILABLE"
            reason_source = "tekton_reference"

        return {
            "name": task_name,
            "displayName": task_name.replace("-", " ").title(),
            "status": task_phase,
            "startTime": start_time,
            "completionTime": completion_time,
            "finally": task_name in finally_task_names,
            "outcome": outcome,
            "reason": reason,
            "reasonCode": reason_code,
            "reasonSource": reason_source,
            "failedStep": failed_step,
            "exitCode": exit_code,
        }

    # Each of these is its own blocking K8s API round-trip — a pipeline
    # with, say, 8 tasks used to mean 8 sequential HTTP calls (and this
    # function itself used to get called *twice* per job-detail page load,
    # once directly and once again inside the now-removed
    # get_current_step_for_job — see api/fournos.py's get_job route).
    # Fanning them out across a small thread pool cuts this stage's wall
    # time from ~N round-trips down to ~1.
    if not child_refs:
        stages = []
    elif len(child_refs) == 1:
        stages = [_fetch_one(child_refs[0])]
    else:
        with ThreadPoolExecutor(max_workers=min(8, len(child_refs))) as pool:
            stages = list(pool.map(_fetch_one, child_refs))

    # Tekton does not create a TaskRun/childReference for a task whose `when`
    # expression evaluates false. Those tasks are reported separately in
    # PipelineRun.status.skippedTasks; include them so the merged timeline does
    # not mislabel a completed conditional task as still queued.
    existing_names = {stage["name"] for stage in stages}
    for skipped in skipped_tasks:
        task_name = skipped.get("name", "") if isinstance(skipped, dict) else ""
        if not task_name or task_name in existing_names:
            continue
        stages.append({
            "name": task_name,
            "displayName": task_name.replace("-", " ").title(),
            "status": "Skipped",
            "startTime": None,
            "completionTime": None,
            "finally": task_name in finally_task_names,
            "outcome": "skipped",
            "reason": normalize_reason(skipped.get("reason")) if isinstance(skipped, dict) else "",
            "reasonCode": "SkippingNoMatch",
            "reasonSource": "tekton_skipped_task",
            "failedStep": "",
            "exitCode": None,
        })
        existing_names.add(task_name)

    stages.sort(
        key=lambda s: (s["finally"], s.get("startTime") or "9999")
    )
    return stages


# -- Pod operations --

def list_pods_for_job(
    job_name: str, namespace: Optional[str] = None
) -> list:
    _ensure_loaded()
    if _core_api is None:
        return []
    ns = namespace or settings.FOURNOS_NAMESPACE
    try:
        result = _core_api.list_namespaced_pod(
            namespace=ns,
            label_selector=f"fournos.dev/job-name={job_name}",
        )
        pods = []
        for pod in result.items:
            created = pod.metadata.creation_timestamp
            age_minutes = 0
            if created:
                delta = datetime.now(timezone.utc) - created.replace(
                    tzinfo=timezone.utc
                )
                age_minutes = int(delta.total_seconds() / 60)

            container_ready = False
            restarts = 0
            exit_code = None
            term_reason = ""
            term_message = ""
            if pod.status.container_statuses:
                for cs in pod.status.container_statuses:
                    if cs.ready:
                        container_ready = True
                    restarts += cs.restart_count
                    terminated = (
                        cs.state.terminated
                        if cs.state and cs.state.terminated
                        else (
                            cs.last_state.terminated
                            if cs.last_state and cs.last_state.terminated
                            else None
                        )
                    )
                    if terminated:
                        exit_code = terminated.exit_code
                        term_reason = terminated.reason or ""
                        term_message = terminated.message or ""

            if pod.metadata.name.startswith("affinity-assistant"):
                continue

            pods.append({
                "name": pod.metadata.name,
                "phase": pod.status.phase or "Unknown",
                "container": (
                    pod.spec.containers[0].name
                    if pod.spec.containers
                    else "unknown"
                ),
                "ready": container_ready,
                "restarts": restarts,
                "age_minutes": age_minutes,
                "exit_code": exit_code,
                "term_reason": term_reason,
                "term_message": term_message,
                "_created": created,
            })
        pods.sort(
            key=lambda p: p["_created"]
            or datetime.min.replace(tzinfo=timezone.utc)
        )
        return pods
    except ApiException as exc:
        logger.error("Failed to list pods for %s: %s", job_name, exc.reason)
        return []


def get_forge_execution_images(
    job_name: str, namespace: Optional[str] = None
) -> list[dict]:
    """Return the observed Forge container image refs and immutable IDs.

    Tekton prefixes step containers with ``step-``.  The image ID is the
    runtime-resolved digest and remains authoritative even when the declared
    image uses a moving tag such as ``latest``.
    """
    _ensure_loaded()
    if _core_api is None:
        return []
    ns = namespace or settings.FOURNOS_NAMESPACE
    try:
        result = _core_api.list_namespaced_pod(
            namespace=ns,
            label_selector=f"fournos.dev/job-name={job_name}",
        )
    except ApiException as exc:
        logger.warning(
            "Failed to read Forge image provenance for %s: %s",
            job_name,
            exc.reason,
        )
        return []

    images: dict[tuple[str, str, str], dict] = {}
    for pod in result.items:
        for container_status in pod.status.container_statuses or []:
            container_name = container_status.name or ""
            if container_name not in {"forge", "step-forge"}:
                continue
            image = container_status.image or ""
            image_id = container_status.image_id or ""
            # A declared tag without the runtime-resolved ID is not immutable
            # evidence. Leave it pending so a later watcher pass can capture
            # the digest once Kubernetes has populated containerStatuses.
            if not image_id:
                continue
            evidence = {
                "image": image,
                "imageID": image_id,
                "container": container_name,
            }
            images[(image, image_id, container_name)] = evidence
    return [images[key] for key in sorted(images)]


_LOG_STREAM_CHUNK_SIZE = 64 * 1024


def _stream_log_response_bytes(response) -> Generator[bytes, None, None]:
    try:
        for chunk in response.stream(amt=_LOG_STREAM_CHUNK_SIZE):
            if chunk:
                yield chunk
    finally:
        release_conn = getattr(response, "release_conn", None)
        if callable(release_conn):
            release_conn()


def read_pod_log(
    pod_name: str,
    namespace: Optional[str] = None,
    container: Optional[str] = None,
    follow: bool = False,
    tail_lines: Optional[int] = None,
) -> Generator:
    _ensure_loaded()
    if _core_api is None:
        yield "Kubernetes client not available"
        return
    ns = namespace or settings.FOURNOS_NAMESPACE
    kwargs: dict = {"name": pod_name, "namespace": ns, "follow": follow}
    if container:
        kwargs["container"] = container
    if tail_lines:
        kwargs["tail_lines"] = tail_lines
    try:
        response = _core_api.read_namespaced_pod_log(
            **kwargs, _preload_content=False
        )
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        buffered = ""
        for chunk in _stream_log_response_bytes(response):
            buffered += decoder.decode(chunk)
            while "\n" in buffered:
                line, buffered = buffered.split("\n", 1)
                yield line.rstrip("\r")
        buffered += decoder.decode(b"", final=True)
        if buffered:
            yield buffered.rstrip("\r")
    except ApiException as exc:
        yield "Error reading logs: {}".format(exc.reason)


def stream_pod_log_bytes(
    pod_name: str,
    namespace: Optional[str] = None,
    container: Optional[str] = None,
) -> Generator[bytes, None, None]:
    """Yield a complete pod log in bounded chunks without materializing it."""
    _ensure_loaded()
    if _core_api is None:
        yield b"Kubernetes client not available\n"
        return
    ns = namespace or settings.FOURNOS_NAMESPACE
    kwargs: dict = {
        "name": pod_name,
        "namespace": ns,
        "follow": False,
        "_preload_content": False,
    }
    if container:
        kwargs["container"] = container
    try:
        response = _core_api.read_namespaced_pod_log(**kwargs)
        yield from _stream_log_response_bytes(response)
    except ApiException as exc:
        yield "Error reading logs: {}\n".format(exc.reason).encode("utf-8")



def sanitize_job_name(prefix: str) -> str:
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    name = "{}-{}".format(prefix, ts).lower()
    name = re.sub(r"[^a-z0-9-]", "-", name)
    name = re.sub(r"-+", "-", name).strip("-")
    return name[:63]
