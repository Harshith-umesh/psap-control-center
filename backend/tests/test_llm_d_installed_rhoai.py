import base64
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from kubernetes import client
from kubernetes.client.rest import ApiException
from urllib3.exceptions import MaxRetryError, SSLError

from app.api import fournos
from app.core.auth import COOKIE_NAME, create_session_token
from app.core.config import settings
from app.services import llm_d_cluster, target_cluster


def csv(name, version, phase="Succeeded", *, reason=None):
    return {
        "metadata": {"name": name},
        "spec": {"version": version},
        "status": {"phase": phase, "reason": reason},
    }


@pytest.fixture
def target(monkeypatch):
    synthetic_kubeconfig = base64.b64encode(
        b"contexts: [{name: fixture}]\n"
        b"clusters: [{name: test, cluster: {server: 'https://api.example.test', insecure-skip-tls-verify: true}}]"
    ).decode()
    secret = Mock(return_value={"data": {"kubeconfig": synthetic_kubeconfig}})
    connection = Mock()
    connection.configuration.host = "https://api.example.test"
    create_client = Mock(return_value=connection)
    operators = Mock()
    monkeypatch.setattr(fournos.k8s, "get_verified_secret", secret)
    monkeypatch.setattr(target_cluster.k8s_config, "new_client_from_config_dict", create_client)
    monkeypatch.setattr(llm_d_cluster.client, "CustomObjectsApi", Mock(return_value=operators))
    return secret, create_client, connection, operators.list_namespaced_custom_object


def test_installed_rhoai_endpoint_uses_workload_kubeconfig_and_requires_authentication(target):
    secret, create_client, connection, list_csvs = target
    list_csvs.return_value = {"items": [
        csv("rhods-operator.3.6.1", "3.6.1", reason="Copied"),
        csv("rhoai3-operator.3.5.4", "3.5.4"),
        csv("rhoai3-operator.3.7.0", "3.7.0", "Installing"),
        csv("opendatahub-operator.v3.6.0", "3.6.0"),
    ]}
    app = FastAPI()
    app.include_router(fournos.router)
    path = "/fournos/projects/llm_d/installed-rhoai"
    with TestClient(app) as api:
        assert api.get(path, params={"cluster": "atlas"}).status_code == 401
        secret.assert_not_called()
        api.cookies.set(COOKIE_NAME, create_session_token("viewer", "user"))
        assert api.get(path, params={"cluster": "../atlas"}).status_code == 422
        secret.assert_not_called()
        response = api.get(path, params={"cluster": "atlas"})

    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json().keys() == {"state", "version", "message", "checked_at"}
    assert response.json()["state"] == "installed"
    assert response.json()["version"] == "3.5.4"
    secret.assert_called_once_with("kubeconfig-atlas", settings.TARGET_CLUSTER_SECRETS_NAMESPACE)
    assert create_client.call_args.args[0]["current-context"] == "fixture"
    assert create_client.call_args.args[0]["clusters"][0]["cluster"] == {"server": "https://api.example.test"}
    list_csvs.assert_called_once_with(
        group="operators.coreos.com", version="v1alpha1", namespace="redhat-ods-operator",
        plural="clusterserviceversions", _request_timeout=(4, 8),
    )
    connection.close.assert_called_once()


@pytest.mark.parametrize(
    "items,state,version",
    [
        ([], "not_detected", None),
        ([csv("rhods-operator.3.5.0", "3.5.0", "Installing")], "unavailable", None),
        ([csv("rhods-operator.3.5.0", "3.5.0", "Replacing")], "installed", "3.5.0"),
        ([csv("rhods-operator.3.5.0", "3.5.0", "Replacing"),
          csv("rhods-operator.3.6.0", "3.6.0")], "installed", "3.6.0"),
        ([csv("rhods-operator.3.5.0", "3.5.0"),
          csv("rhoai3-operator.3.6.0", "3.6.0")], "unavailable", None),
    ],
)
def test_distinguishes_installation_states(target, items, state, version):
    secret, _, _, list_csvs = target
    list_csvs.return_value = {"items": items}
    result = llm_d_cluster.get_installed_rhoai("atlas", secret)
    assert (result.state, result.version) == (state, version)


def test_insufficient_access_is_unavailable_and_closes_client(target):
    secret, _, connection, list_csvs = target
    list_csvs.side_effect = ApiException(status=403)
    result = llm_d_cluster.get_installed_rhoai("atlas", secret)
    assert result.state == "unavailable"
    assert result.message == "The workload kubeconfig cannot read installed operators."
    connection.close.assert_called_once()


def test_untrusted_workload_certificate_reports_unavailable(target):
    secret, _, _, list_csvs = target
    list_csvs.side_effect = MaxRetryError(None, "/", SSLError("certificate verify failed"))
    result = llm_d_cluster.get_installed_rhoai("atlas", secret)
    assert result.state == "unavailable"
    assert result.message == "Could not verify the workload API certificate."


def test_workload_endpoint_requires_https(target):
    secret, _, connection, list_csvs = target
    connection.configuration.host = "http://api.example.test"
    result = llm_d_cluster.get_installed_rhoai("atlas", secret)
    assert result.state == "unavailable"
    assert result.message == "The workload API endpoint must use HTTPS."
    list_csvs.assert_not_called()
    connection.close.assert_called_once()


def test_verified_secret_reader_uses_management_ca(monkeypatch):
    configuration = client.Configuration(host="https://management.example.test")
    configuration.verify_ssl = False
    configuration.ssl_ca_cert = "/example/management-ca.crt"
    monkeypatch.setattr(settings, "HEARTH_ENABLED", True)
    monkeypatch.setattr(settings, "HEARTH_KUBECONFIG_PATH", "/example/management.kubeconfig")
    load_config = Mock(return_value=configuration)
    monkeypatch.setattr(fournos.k8s, "management_configuration", load_config)
    read_secret = Mock(return_value=Mock(to_dict=Mock(return_value={"data": {}})))
    monkeypatch.setattr(client.CoreV1Api, "read_namespaced_secret", read_secret)

    assert fournos.k8s.get_verified_secret("kubeconfig-atlas", "secrets") == {"data": {}}
    load_config.assert_called_once_with("/example/management.kubeconfig")
    assert configuration.verify_ssl is True
    assert configuration.ssl_ca_cert == "/example/management-ca.crt"
    read_secret.assert_called_once_with(
        name="kubeconfig-atlas", namespace="secrets", _request_timeout=settings.FOURNOS_K8S_TIMEOUT
    )
