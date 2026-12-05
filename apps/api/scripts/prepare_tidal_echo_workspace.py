"""Prepare an empty, isolated Tidal Echo authentication workspace."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
from typing import Any


BASE_URL = "https://newapi.moeraku.com/v1"
INITIAL_MODEL_ID = "deepseek-v4.1-flash-1017"


def prepare_workspace(workspace: Path, prior_connection_ledger: Path) -> dict[str, Any]:
    workspace = workspace.resolve()
    if (workspace / "workspace-summary.json").exists():
        raise FileExistsError("TIDAL_ECHO_WORKSPACE_ALREADY_EXISTS")

    database_path = workspace / "tidal-echo.sqlite"
    env_path = workspace / ".env"
    if workspace.exists():
        allowed_names = {".env", "tidal-echo.sqlite"}
        unexpected = {
            path.name
            for path in workspace.iterdir()
            if path.name not in allowed_names
            and not path.name.startswith("tidal-echo.legacy-backup-")
            and not path.name.startswith("tidal-echo.migration-backup-")
        }
        if unexpected:
            raise ValueError("TIDAL_ECHO_WORKSPACE_PARTIAL_STATE_UNEXPECTED")
    else:
        workspace.mkdir(parents=True, exist_ok=False)

    ledger = json.loads(prior_connection_ledger.read_text(encoding="utf-8"))
    if ledger.get("attempt_count") != 1 or not ledger.get("attempts"):
        raise ValueError("TIDAL_ECHO_PRIOR_CONNECTION_RECORD_INVALID")
    previous_attempt = ledger["attempts"][0]
    if previous_attempt.get("upstream_status") != 401 or previous_attempt.get("error_code") != "MODEL_AUTH_FAILED":
        raise ValueError("TIDAL_ECHO_PRIOR_CONNECTION_STATUS_UNEXPECTED")

    if not env_path.exists():
        from cryptography.fernet import Fernet

        master_key = Fernet.generate_key().decode("ascii")
        env_path.write_text(
            "\n".join(
                [
                    "AI_PROVIDER=disabled",
                    "AI_EMBEDDING_PROVIDER=disabled",
                    f"AI_CREDENTIAL_MASTER_KEY={master_key}",
                    "AI_TIMEOUT_SECONDS=120",
                    "AI_TEMPERATURE=0.7",
                    "AI_TOP_P=0.9",
                    "AI_SEED=731",
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        try:
            env_path.chmod(0o600)
        except OSError:
            pass
        master_key = ""

    os.environ["DATABASE_URL"] = "sqlite:///" + database_path.as_posix()
    os.environ["AI_PROVIDER"] = "disabled"
    os.environ["AI_API_KEY"] = ""
    os.environ["AI_EMBEDDING_PROVIDER"] = "disabled"
    os.environ["AI_EMBEDDING_API_KEY"] = ""
    os.environ.pop("AI_MAX_OUTPUT_TOKENS", None)
    os.environ["AI_TEMPERATURE"] = "0.7"
    os.environ["AI_TOP_P"] = "0.9"
    os.environ["AI_SEED"] = "731"
    os.environ.pop("AI_CREDENTIAL_MASTER_KEY", None)
    os.chdir(workspace)

    api_root = Path(__file__).resolve().parents[1]
    repository_root = api_root.parents[1]
    sys.path.insert(0, str(api_root))
    from app.settings import Settings, get_settings

    Settings.model_config["env_file"] = str(env_path)
    get_settings.cache_clear()
    os.chdir(repository_root)

    from app.local_db import prepare_sqlite_database

    prepare_sqlite_database()

    from app.db import SessionLocal, engine
    from app.models import Project, ProjectModelConfig

    with SessionLocal() as db:
        project = Project(
            name="《潮汐回声》隔离实战",
            target_chapter_words=3000,
            min_chapter_words=2500,
            max_chapter_words=3500,
        )
        db.add(project)
        db.flush()
        db.add(
            ProjectModelConfig(
                project_id=project.id,
                provider="openai_compatible",
                base_url=BASE_URL,
                single_model_mode=True,
                shared_model=INITIAL_MODEL_ID,
                character_model=INITIAL_MODEL_ID,
                world_model=INITIAL_MODEL_ID,
                director_model=INITIAL_MODEL_ID,
                repair_model=INITIAL_MODEL_ID,
                writer_model=INITIAL_MODEL_ID,
                critic_model=INITIAL_MODEL_ID,
                auto_failover=False,
                max_repair_attempts=0,
                max_retries=0,
                embedding_enabled=False,
                embedding_provider="disabled",
            )
        )
        db.commit()
        project_id = project.id
    engine.dispose()

    prior_call = {
        "provider": previous_attempt.get("provider"),
        "base_url": previous_attempt.get("base_url"),
        "model": previous_attempt.get("model"),
        "status": previous_attempt.get("status"),
        "upstream_status": previous_attempt.get("upstream_status"),
        "error_code": previous_attempt.get("error_code"),
        "attempts": previous_attempt.get("attempts"),
        "usage_status": "UNKNOWN",
        "provider_cost_status": "UNKNOWN",
        "started_at": previous_attempt.get("started_at"),
        "finished_at": previous_attempt.get("finished_at"),
    }
    summary = {
        "workspace": str(workspace),
        "database": str(database_path),
        "project_id": project_id,
        "settings_url": f"http://127.0.0.1:3002/projects/{project_id}/model-config",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "project_name": "《潮汐回声》隔离实战",
        "provider": "openai_compatible; credential entry and manual connection test required",
        "base_url": BASE_URL,
        "initial_model_id": INITIAL_MODEL_ID,
        "embedding": "disabled",
        "story_seed": None,
        "chapters_created": 0,
        "previous_provider_call": prior_call,
        "previous_provider_call_cost_reconciled": False,
        "account_limit_changed": False,
    }
    (workspace / "provider-call-ledger.json").write_text(
        json.dumps({
            "schema_version": 1,
            "project_id": project_id,
            "historical_calls": [prior_call],
            "attempts": [],
            "created_at": summary["created_at"],
            "updated_at": summary["created_at"],
        }, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (workspace / "workspace-summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (workspace / "README.md").write_text(
        "# 《潮汐回声》隔离实战工作区\n\n"
        "这是空白的本机验收工作区，不含小说设定或正文。生成路由已指向 OpenAI Compatible 服务，Embedding 关闭。\n\n"
        "旧试验的 401 请求摘要保存在 `provider-call-ledger.json` 的 `historical_calls` 中，usage 与费用状态保留为 UNKNOWN。新调用单独写入 `attempts`。\n"
        "请在本机模型设置页输入并保存新密钥，然后手动点击连接测试。设置页不会自动发送模型请求。正式小说生成不设硬编码 token 上限。\n",
        encoding="utf-8",
    )
    return {
        key: summary[key]
        for key in (
            "workspace",
            "database",
            "project_id",
            "settings_url",
            "provider",
            "initial_model_id",
            "chapters_created",
        )
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--prior-connection-ledger", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(prepare_workspace(args.workspace, args.prior_connection_ledger), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
