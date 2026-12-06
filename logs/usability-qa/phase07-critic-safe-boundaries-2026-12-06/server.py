import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
os.environ["DATABASE_URL"] = "sqlite:///" + (Path(__file__).parent / "synthetic.sqlite").as_posix()
os.environ["NARRATIVE_ALLOWED_ORIGINS"] = "http://127.0.0.1:3026"
os.environ["AI_PROVIDER"] = "disabled"
os.environ["AI_EMBEDDING_PROVIDER"] = "disabled"
os.environ["AI_API_KEY"] = ""
os.environ["AI_EMBEDDING_API_KEY"] = ""
os.environ["AI_CREDENTIAL_MASTER_KEY"] = ""
os.environ.pop("TIDAL_ECHO_WORKSPACE_ROOT", None)
os.environ.pop("LITERARY_EXPERIMENT_ROOT", None)
from app.settings import Settings
Settings.model_config["env_file"] = None
from app.db import Base, engine
from app import models
Base.metadata.create_all(engine)
import uvicorn
uvicorn.run("app.main:app", host="127.0.0.1", port=8026)
