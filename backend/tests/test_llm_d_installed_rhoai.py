import base64
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from kubernetes.client.rest import ApiException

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
    synthetic_kubeconfig = base64.b64encode(b"contexts: [{name: fixture}]").decode()
    secret = Mock(return_value={"data": {"kubeconfig": synthetic_kubeconfig}})
    connection = Mock()
    create_client = Mock(return_value=connection)
    operators = Mock()
    monkeypatch.setattr(fournos.k8s, "get_secret", secret)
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
