"""Connect to a Fournos workload cluster using its management-cluster kubeconfig."""

from __future__ import annotations

import base64
import logging
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from urllib.parse import urlsplit

import yaml
from kubernetes import client, config as k8s_config
from kubernetes.client.rest import ApiException
from urllib3.exceptions import HTTPError

from app.core.config import settings

logger = logging.getLogger(__name__)
_DNS_LABEL = re.compile(r"^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$")


class TargetClusterError(Exception):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def is_dns_label(value: str) -> bool:
    return len(value) <= 63 and bool(_DNS_LABEL.fullmatch(value))


def decode_kubeconfig(secret: dict | None) -> dict:
    malformed = "Target-cluster credentials are unavailable or malformed."
    encoded = ((secret or {}).get("data") or {}).get("kubeconfig")
    if not encoded:
        raise TargetClusterError(503, malformed)
    try:
        kubeconfig = yaml.safe_load(base64.b64decode(encoded, validate=True))
    except (ValueError, TypeError, yaml.YAMLError) as exc:
        raise TargetClusterError(503, malformed) from exc
    if not isinstance(kubeconfig, dict):
        raise TargetClusterError(503, malformed)
    if not kubeconfig.get("current-context"):
        contexts = kubeconfig.get("contexts")
        if not isinstance(contexts, list) or not contexts or not isinstance(contexts[0], dict) or not contexts[0].get("name"):
            raise TargetClusterError(503, malformed)
        kubeconfig["current-context"] = contexts[0]["name"]
    return kubeconfig


@contextmanager
def connect_target_cluster(
    cluster: str,
    secret_reader: Callable[[str, str], dict | None],
    *,
    require_verified_tls: bool = False,
) -> Iterator[client.ApiClient]:
    if not is_dns_label(cluster):
        raise TargetClusterError(400, "Select a valid target cluster.")
    try:
        secret = secret_reader(f"kubeconfig-{cluster}", settings.TARGET_CLUSTER_SECRETS_NAMESPACE)
    except (ApiException, HTTPError, RuntimeError) as exc:
        logger.warning("Cannot read target cluster credentials (status=%s)", getattr(exc, "status", None))
        raise TargetClusterError(503, "Target-cluster credentials could not be read.") from exc

    kubeconfig = decode_kubeconfig(secret)
    try:
        if require_verified_tls:
            for entry in kubeconfig.get("clusters") or []:
                entry["cluster"].pop("insecure-skip-tls-verify", None)
        target_client = k8s_config.new_client_from_config_dict(kubeconfig)
    except Exception as exc:
        logger.warning("Could not initialize target-cluster client (%s)", type(exc).__name__)
        raise TargetClusterError(502, "Could not connect to the target cluster.") from exc

    try:
        if require_verified_tls and urlsplit(target_client.configuration.host).scheme != "https":
            raise TargetClusterError(502, "The workload API endpoint must use HTTPS.")
        yield target_client
    finally:
        try:
            target_client.close()
        except Exception:
            logger.debug("Could not close target cluster client")
