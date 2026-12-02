from unittest.mock import Mock
import sqlglot
from sqlglot import exp

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from ksher_agent_data_mcp import api
from ksher_agent_data_mcp.config import Settings
from ksher_agent_data_mcp.db import sql_guard as guard_module
from ksher_agent_data_mcp.db.sql_guard import SqlGuard
from ksher_agent_data_mcp.metadata import catalog as catalog_module
from ksher_agent_data_mcp.metadata.catalog import TChouseCMetadataCatalog
from ksher_agent_data_mcp.models.contracts import CredentialRef, UserContext, Status
from ksher_agent_data_mcp.dependencies import build_container
from ksher_agent_data_mcp.tools.service import DataMcpService


def credential():
    return CredentialRef(user_union_id="on_example_user", user_email="synthetic@example.invalid",
                         tchouse_account="synthetic_user", datasource="tchouse-c",
                         jdbc_url="jdbc:clickhouse://example.invalid:8123/analytics;user=synthetic;password=synthetic",
                         password_secret_ref="secret://synthetic")


def guard(monkeypatch, allowed=True, schema=True):
    calls = []

    def metadata_execute(*, sql, **kwargs):
        calls.append(sql)
        if sql.startswith("CHECK GRANT SELECT ON "):
            return {"data": [{"result": 1 if allowed else 0}]}
        if sql.startswith("DESCRIBE TABLE "):
            return {"data": [{"name": "amount", "type": "UInt64"}]} if schema else {"data": []}
        raise AssertionError("non-metadata query reached receipt validation")

    probe = Mock(side_effect=AssertionError("submitted SQL probe must not execute"))
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", metadata_execute)
    monkeypatch.setattr(guard_module, "execute_clickhouse_json", probe)
    settings = Settings(METADATA_PROVIDER="tchouse_c", REQUIRE_PARTITION_FILTER=False)
    return SqlGuard(settings, TChouseCMetadataCatalog(settings)), calls, probe


def test_receipt_validation_never_executes_scalar_subquery(monkeypatch):
    instance, calls, probe = guard(monkeypatch)
    result = instance.validate(UserContext(union_id="on_example_user"),
        "SELECT throwIf((SELECT sum(amount) FROM analytics.payments) > 0) AS marker",
        credential=credential(), receipt_only=True)
    assert result.status == Status.SUCCESS
    assert calls == ["CHECK GRANT SELECT ON `analytics`.`payments`", "DESCRIBE TABLE `analytics`.`payments`"]
    probe.assert_not_called()


def test_receipt_sql_looking_literals_never_enter_metadata_requests(monkeypatch):
    instance, calls, probe = guard(monkeypatch)
    result = instance.validate(UserContext(union_id="on_example_user"),
        "SELECT 'DROP TABLE secret; SELECT throwIf(1)' AS marker, amount FROM analytics.payments",
        credential=credential(), receipt_only=True)
    assert result.status == Status.SUCCESS
    assert calls == ["CHECK GRANT SELECT ON `analytics`.`payments`", "DESCRIBE TABLE `analytics`.`payments`"]
    probe.assert_not_called()


@pytest.mark.parametrize("sql", ["SELECT * FROM numbers(10)", "SELECT * FROM file('/tmp/secret')",
                                 "SELECT * FROM url('https://example.invalid/data', CSV)"])
def test_receipt_table_functions_never_reach_metadata(monkeypatch, sql):
    instance, calls, probe = guard(monkeypatch)
    result = instance.validate(UserContext(union_id="on_example_user"), sql,
                               credential=credential(), receipt_only=True)
    assert result.status != Status.SUCCESS
    assert calls == []
    probe.assert_not_called()


def test_receipt_backslash_backtick_identifiers_remain_one_quoted_table(monkeypatch):
    instance, calls, probe = guard(monkeypatch)
    identifier = "pay\\`ments"
    quoted = "`" + identifier.replace("\\", "\\\\").replace("`", "``") + "`"
    result = instance.validate(UserContext(union_id="on_example_user"),
        f"SELECT amount FROM `analytics`.{quoted}", credential=credential(), receipt_only=True)
    assert result.status == Status.SUCCESS
    assert calls == [f"CHECK GRANT SELECT ON `analytics`.{quoted}", f"DESCRIBE TABLE `analytics`.{quoted}"]
    described = sqlglot.parse_one(calls[1], dialect="clickhouse")
    tables = list(described.find_all(exp.Table))
    assert len(tables) == 1
    assert tables[0].name == identifier
    assert tables[0].db == "analytics"
    assert not list(described.find_all(exp.Func))
    assert not list(described.find_all(exp.Literal))
    probe.assert_not_called()


@pytest.mark.parametrize("sql,allowed,schema,expected", [
    ("SELECT absent FROM analytics.payments", True, True, "unknown_column"),
    ("SELECT amount FROM analytics.payments", False, True, "permission_denied"),
    ("SELECT amount FROM analytics.payments", True, False, "metadata_lookup_error"),
    ("DELETE FROM analytics.payments", True, True, "dangerous_statement"),
])
def test_receipt_schema_acl_and_ast_fail_closed(monkeypatch, sql, allowed, schema, expected):
    instance, calls, probe = guard(monkeypatch, allowed, schema)
    result = instance.validate(UserContext(union_id="on_example_user"), sql,
                               credential=credential(), receipt_only=True)
    assert result.status != Status.SUCCESS
    assert expected in [issue.code for issue in result.issues]
    probe.assert_not_called()


def test_single_validation_keeps_existing_query_probe(monkeypatch):
    instance, calls, probe = guard(monkeypatch)
    probe.side_effect = None
    probe.return_value = {"data": []}
    result = instance.validate(UserContext(union_id="on_example_user"), "SELECT amount FROM analytics.payments", credential=credential())
    assert result.status == Status.SUCCESS
    probe.assert_called_once()
    assert "_mcp_query_probe LIMIT 0" in probe.call_args.kwargs["sql"]
    assert calls == []


def test_receipt_rechecks_acl_without_reusing_a_prior_table_probe_cache(monkeypatch):
    instance, calls, probe = guard(monkeypatch)
    user = UserContext(union_id="on_example_user")
    assert instance.validate(user, "SELECT amount FROM analytics.payments", credential=credential(), receipt_only=True).status == Status.SUCCESS
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", lambda **kwargs: {"data": [{"result": 0}]})
    result = instance.validate(user, "SELECT amount FROM analytics.payments", credential=credential(), receipt_only=True)
    assert result.status != Status.SUCCESS
    assert "permission_denied" in [issue.code for issue in result.issues]
    probe.assert_not_called()


def test_internal_route_requires_auth_and_passes_strict_receipt_flag(monkeypatch):
    monkeypatch.setattr(api.settings, "internal_auth_token", SecretStr("synthetic-internal"))
    validate = Mock(return_value={"status": "ok"})
    monkeypatch.setattr(api.service, "validate_sql_for_user", validate)
    client = TestClient(api.app)
    payload = {"request_user_union_id": "on_example_user", "sql": "SELECT 1", "receipt_only": True}
    assert client.post("/agent/validate-sql", json=payload).status_code == 401
    assert client.post("/agent/validate-sql", json=payload, headers={"X-Internal-Auth": "synthetic-internal"}).status_code == 200
    assert validate.call_args.kwargs["receipt_only"] is True
    assert client.post("/agent/validate-sql", json={key: value for key, value in payload.items() if key != "receipt_only"}, headers={"X-Internal-Auth": "synthetic-internal"}).status_code == 200
    assert validate.call_args.kwargs["receipt_only"] is False
    payload["receipt_only"] = "true"
    assert client.post("/agent/validate-sql", json=payload, headers={"X-Internal-Auth": "synthetic-internal"}).status_code == 422


def test_service_forwards_receipt_policy_only_to_validation(monkeypatch):
    service = DataMcpService(build_container(Settings(REQUIRE_PARTITION_FILTER=False, CREDENTIAL_PROVIDER="memory")))
    monkeypatch.setattr(service, "_resolve_validation_credential", lambda *args: credential())
    seen = []
    original = service.container.sql_guard.validate

    def validate(*args, **kwargs):
        seen.append(kwargs.get("receipt_only"))
        return original(*args, **kwargs)

    monkeypatch.setattr(SqlGuard, "validate", lambda self, *args, **kwargs: validate(*args, **kwargs))
    service.validate_sql_for_user("on_example_user", "ou_example_user", "SELECT 1", receipt_only=True)
    assert seen == [True]
