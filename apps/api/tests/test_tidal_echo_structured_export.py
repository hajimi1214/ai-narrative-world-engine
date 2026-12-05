import json
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.export_tidal_echo_structured_reference_materials import export_structured_reference_materials


def test_structured_export_preflight_recognizes_canonical_world_archive(tmp_path):
    workspace = tmp_path / "tidal-echo"
    output = workspace / "output"
    output.mkdir(parents=True)
    (workspace / "tidal-echo.sqlite").touch()
    (workspace / "workspace-summary.json").write_text(
        json.dumps({"project_id": "synthetic-project"}),
        encoding="utf-8",
    )
    canonical_archive = output / "world_archive-from-database.json"
    canonical_archive.write_text("{}\n", encoding="utf-8")

    with pytest.raises(FileExistsError, match="TIDAL_ECHO_STRUCTURED_EXPORT_EXISTS"):
        export_structured_reference_materials(workspace)

    assert canonical_archive.read_text(encoding="utf-8") == "{}\n"
    assert sorted(path.name for path in output.iterdir()) == ["world_archive-from-database.json"]
