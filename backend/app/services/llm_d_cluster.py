"""Read the installed RHOAI operator version on an llm-d workload cluster."""

from collections.abc import Callable
from datetime import datetime, timezone

from kubernetes import client
from kubernetes.client.rest import ApiException
from urllib3.exceptions import HTTPError, MaxRetryError, SSLError

from app.schemas.fournos import InstalledRhoaiResponse
from app.services.target_cluster import TargetClusterError, connect_target_cluster

_OPERATOR_NAMESPACE = "redhat-ods-operator"
_RHOAI_CSV_PREFIXES = ("rhods-operator.", "rhoai3-operator.")


def get_installed_rhoai(
    cluster: str, secret_reader: Callable[[str, str], dict | None]
) -> InstalledRhoaiResponse:
    checked_at = datetime.now(timezone.utc)
    try:
        with connect_target_cluster(cluster, secret_reader, require_verified_tls=True) as target_client:
            collection = client.CustomObjectsApi(target_client).list_namespaced_custom_object(
                group="operators.coreos.com",
                version="v1alpha1",
                namespace=_OPERATOR_NAMESPACE,
                plural="clusterserviceversions",
                _request_timeout=(4, 8),
            )
    except TargetClusterError as exc:
        return InstalledRhoaiResponse(state="unavailable", message=exc.detail, checked_at=checked_at)
    except ApiException as exc:
        if exc.status == 404:
            return InstalledRhoaiResponse(state="not_detected", checked_at=checked_at)
        message = (
            "The workload kubeconfig cannot read installed operators."
            if exc.status in (401, 403)
            else "Could not read installed operators on the target cluster."
        )
        return InstalledRhoaiResponse(state="unavailable", message=message, checked_at=checked_at)
    except HTTPError as exc:
        cause = exc.reason if isinstance(exc, MaxRetryError) else exc
        message = (
            "Could not verify the workload API certificate."
            if isinstance(cause, SSLError)
            else "Could not reach the target cluster."
        )
        return InstalledRhoaiResponse(
            state="unavailable", message=message, checked_at=checked_at
        )

    candidates = [
        csv for csv in collection.get("items", [])
        if csv["metadata"]["name"].startswith(_RHOAI_CSV_PREFIXES)
        and not csv["metadata"].get("deletionTimestamp")
        and csv.get("status", {}).get("reason") != "Copied"
        and "olm.copiedFrom" not in (csv["metadata"].get("labels") or {})
    ]
    versions_by_phase: dict[str, set[str]] = {"Succeeded": set(), "Replacing": set()}
    for csv in candidates:
        phase = csv.get("status", {}).get("phase")
        version = csv.get("spec", {}).get("version")
        if phase in versions_by_phase and isinstance(version, str) and version.strip():
            versions_by_phase[phase].add(version.strip())
    versions = versions_by_phase["Succeeded"] or versions_by_phase["Replacing"]
    if len(versions) == 1:
        return InstalledRhoaiResponse(state="installed", version=versions.pop(), checked_at=checked_at)
    if not candidates:
        return InstalledRhoaiResponse(state="not_detected", checked_at=checked_at)
    message = (
        "More than one RHOAI operator version is present."
        if versions else "OLM has yet to report a completed RHOAI installation."
    )
    return InstalledRhoaiResponse(state="unavailable", message=message, checked_at=checked_at)
