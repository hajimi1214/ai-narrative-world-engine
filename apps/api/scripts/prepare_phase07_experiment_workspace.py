"""Prepare the private phase-7 database and frozen literary experiment."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import platform
from pathlib import Path
import subprocess
import sys
from typing import Any


PROVIDER = "openai_compatible"
BASE_URL = "https://newapi.moeraku.com/v1"
MODEL_ID = "deepseek-v4.1-flash-1017"
SAMPLING = {"temperature": 0.7, "top_p": 0.9, "seed": 731}
TOKEN_BUDGET_PER_CONDITION = 100000


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _implementation_fingerprint(root: Path, condition: str, files: list[str]) -> str:
    digest = hashlib.sha256()
    digest.update(condition.encode("utf-8"))
    for relative in files:
        digest.update(relative.encode("utf-8"))
        digest.update((root / relative).read_bytes())
    return digest.hexdigest()


def _runtime_provenance(repository_root: Path) -> dict[str, Any]:
    dependency_files = ("pyproject.toml", "uv.lock")
    entrypoints = (
        "apps/api/scripts/prepare_phase07_experiment_workspace.py",
        "apps/api/scripts/run_phase07_chapter.py",
        "apps/api/scripts/run_phase07_c_engine_chapter.py",
    )
    source_roots = (
        repository_root / "apps/api/app",
        repository_root / "apps/api/scripts",
        repository_root / "apps/api/alembic",
    )
    source_digest = hashlib.sha256()
    source_files = sorted(
        path
        for source_root in source_roots
        for path in source_root.rglob("*")
        if path.is_file() and path.suffix in {".py", ".ini", ".mako"}
    )
    source_files.append(repository_root / "apps/api/alembic.ini")
    source_files.sort()
    for path in source_files:
        relative = path.relative_to(repository_root).as_posix()
        source_digest.update(relative.encode("utf-8"))
        source_digest.update(b"\0")
        source_digest.update(path.read_bytes())
        source_digest.update(b"\0")

    status = subprocess.run(
        ["git", "-C", str(repository_root), "status", "--porcelain", "--untracked-files=all", "--", "apps/api/app", "apps/api/scripts", "apps/api/alembic", "apps/api/alembic.ini", "pyproject.toml", "uv.lock"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    provenance = {
        "python_implementation": platform.python_implementation(),
        "python_version": platform.python_version(),
        "platform": f"{platform.system()}-{platform.release()}-{platform.machine()}",
        "api_source_tree_sha256": source_digest.hexdigest(),
        "dependency_files_sha256": {
            relative: _digest((repository_root / relative).read_bytes())
            for relative in dependency_files
        },
        "entrypoint_sha256": {
            relative: _digest((repository_root / relative).read_bytes())
            for relative in entrypoints
        },
        "runtime_support_files_sha256": {
            relative: _digest((repository_root / relative).read_bytes())
            for relative in ("apps/api/alembic.ini", "apps/api/alembic/script.py.mako")
        },
        "relevant_worktree_dirty": bool(status.strip()),
    }
    canonical = json.dumps(provenance, sort_keys=True, separators=(",", ":"))
    provenance["fingerprint"] = _digest(canonical.encode("utf-8"))
    return provenance


def prepare_workspace(
    workspace: Path,
    experiment_template: Path,
    pilot_manifest: Path,
) -> dict[str, Any]:
    workspace = workspace.resolve()
    workspace.mkdir(parents=True, exist_ok=False)
    evaluation_root = workspace / "evaluation"
    evaluation_root.mkdir()
    database_path = workspace / "literary-pilot.sqlite"

    from cryptography.fernet import Fernet

    local_master_key = Fernet.generate_key().decode("ascii")
    env_lines = [
        "AI_PROVIDER=disabled",
        "AI_EMBEDDING_PROVIDER=disabled",
        f"AI_CREDENTIAL_MASTER_KEY={local_master_key}",
        "AI_TIMEOUT_SECONDS=120",
        "AI_MAX_OUTPUT_TOKENS=4096",
        f"AI_TEMPERATURE={SAMPLING['temperature']}",
        f"AI_TOP_P={SAMPLING['top_p']}",
        f"AI_SEED={SAMPLING['seed']}",
    ]
    env_path = workspace / ".env"
    env_path.write_text("\n".join(env_lines) + "\n", encoding="utf-8")
    try:
        env_path.chmod(0o600)
    except OSError:
        pass
    local_master_key = ""

    os.environ.update({
        "DATABASE_URL": "sqlite:///" + database_path.as_posix(),
        "LITERARY_EXPERIMENT_ROOT": str(evaluation_root / "frozen-pilot"),
        "AI_PROVIDER": "disabled",
        "AI_API_KEY": "",
        "AI_EMBEDDING_PROVIDER": "disabled",
        "AI_EMBEDDING_API_KEY": "",
        "AI_MAX_OUTPUT_TOKENS": "4096",
        "AI_TEMPERATURE": str(SAMPLING["temperature"]),
        "AI_TOP_P": str(SAMPLING["top_p"]),
        "AI_SEED": str(SAMPLING["seed"]),
    })
    os.environ.pop("AI_CREDENTIAL_MASTER_KEY", None)
    os.environ.pop("AI_API_KEY", None)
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
    from app.models import Project

    with SessionLocal() as db:
        connection_project = Project(name="第七阶段模型连接测试（隔离工作区）")
        db.add(connection_project)
        db.commit()
        connection_project_id = connection_project.id
    engine.dispose()
    from app.literary_experiment_runner import CONDITION_ORDER, create_frozen_experiment_directory

    manifest_bytes = pilot_manifest.read_bytes()
    manifest = json.loads(manifest_bytes.decode("utf-8"))
    record = json.loads(experiment_template.read_text(encoding="utf-8"))
    from app.writer import WriterPromptBuilder
    tasks = [
        {"id": task["id"], "chapters": len(task["chapters"]), "genre": task["genre"]}
        for task in manifest["tasks"]
    ]
    prompts = {
        condition: WriterPromptBuilder.condition_prompt_fingerprint(condition)
        for condition in ("A_BASELINE", "B_MEMORY", "C_ENGINE")
    }
    source_files = {
        "A_BASELINE": ["apps/api/app/writer.py", "apps/api/app/literary_experiment_runner.py"],
        "B_MEMORY": ["apps/api/app/writer.py", "apps/api/app/literary_experiment_runner.py"],
        "C_ENGINE": [
            "apps/api/app/auto_director.py",
            "apps/api/app/runtime.py",
            "apps/api/app/chapter_world_branch.py",
            "apps/api/app/writer.py",
            "apps/api/app/literary_experiment_runner.py",
        ],
    }
    record.update({
        "system_revision": subprocess.run(
            ["git", "-C", str(repository_root), "rev-parse", "HEAD"],
            check=True, capture_output=True, text=True,
        ).stdout.strip(),
        "runtime_provenance": _runtime_provenance(repository_root),
        "corpus_manifest": "pilot-manifest.json",
        "corpus_manifest_sha256": _digest(manifest_bytes),
        "status": "PLANNED",
        "tasks": tasks,
        "analysis": {
            **record["analysis"],
            "items_per_condition": len(tasks),
            "chapters_per_task_condition": 3,
            "generation_unit": "task_condition_chapter",
            "paired_rating_unit": "task_three_chapter_window",
        },
        "generation": {
            **record["generation"],
            "model_provider": PROVIDER,
            "model_name": MODEL_ID,
            "prompt_fingerprint": _digest(json.dumps(prompts, sort_keys=True).encode("utf-8")),
            "sampling": SAMPLING,
            "per_condition_token_budget": TOKEN_BUDGET_PER_CONDITION,
            "failure_and_retry_policy": "No provider internal retries. Persist each chapter attempt. Stop before another chapter until usage and supplier CNY cost are reconciled.",
            "condition_model_names": {condition: MODEL_ID for condition in CONDITION_ORDER},
            "condition_prompt_fingerprints": prompts,
            "condition_implementation_fingerprints": {
                condition: _implementation_fingerprint(repository_root, condition, files)
                for condition, files in source_files.items()
            },
        },
        "connection_test": {
            "provider": PROVIDER,
            "base_url": BASE_URL,
            "model": MODEL_ID,
            "project_id": connection_project_id,
            "max_requests": 1,
            "max_output_tokens": 64,
            "retry_limit": 0,
            "hard_cny_limit": 10.0,
            "provider_account_hard_cap_confirmed_by_author": False,
            "status": "NOT_STARTED",
            "attempts": [],
        },
        "cost_control": {
            **(record.get("cost_control") or {}),
            "currency": "CNY",
            "total_hard_limit": 300.0,
            "connection_test_limit": 10.0,
            "connection_test_billed_cost": None,
            "total_billed_cost": None,
            "provider_account_cap": None,
            "provider_account_spend": None,
            "reserved_cost": 0.0,
            "provider_account_cap_confirmed": False,
            "status": "UNKNOWN",
            "reconciliation_required_before_next_call": True,
        },
    })

    run_directory = evaluation_root / "frozen-pilot"
    frozen = create_frozen_experiment_directory(run_directory, record, pilot_manifest)
    frozen["connection_test"] = record["connection_test"]
    frozen["connection_test_project_id"] = connection_project_id
    frozen["cost_control"] = record["cost_control"]
    experiment_path = run_directory / "experiment.json"
    experiment_path.write_text(json.dumps(frozen, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary = {
        "prepared_at": datetime.now(timezone.utc).isoformat(),
        "workspace": str(workspace),
        "database": str(database_path),
        "experiment_directory": str(run_directory),
        "experiment_record": str(experiment_path),
        "connection_test_project_id": connection_project_id,
        "experiment_id": frozen["experiment_id"],
        "provider": PROVIDER,
        "model_id": MODEL_ID,
        "base_url": BASE_URL,
        "sampling": SAMPLING,
        "chapter_unit_count": len(frozen["chapter_units"]),
        "conditions": list(CONDITION_ORDER),
        "embedding": "disabled",
        "real_model_calls": 0,
    }
    (workspace / "workspace-summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--experiment-template", type=Path, required=True)
    parser.add_argument("--pilot-manifest", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(prepare_workspace(args.workspace, args.experiment_template, args.pilot_manifest), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
