import os

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from .api import router
from .auto_director_worker import AutoDirectorWorker

app = FastAPI(title="AI Narrative World Engine API", version="0.4.0-rc.1")


def allowed_web_origins() -> list[str]:
    defaults = [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:4300",
        "http://127.0.0.1:4300",
    ]
    configured = os.getenv("NARRATIVE_ALLOWED_ORIGINS", "")
    extra = [origin.strip().rstrip("/") for origin in configured.split(",") if origin.strip()]
    return list(dict.fromkeys([*defaults, *extra]))


app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_web_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def protect_browser_mutations_and_add_headers(request: Request, call_next):
    origin = request.headers.get("origin")
    if request.method not in {"GET", "HEAD", "OPTIONS"} and origin and origin not in allowed_web_origins():
        response = JSONResponse(
            status_code=403,
            content={"detail": {"code": "CROSS_ORIGIN_REQUEST_BLOCKED"}},
        )
    else:
        response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    return response


app.include_router(router)
auto_director_worker = AutoDirectorWorker()

@app.on_event("startup")
def start_local_workers() -> None:
    if os.getenv("TIDAL_ECHO_SAFE_PREVIEW_MODE") == "1":
        return
    auto_director_worker.start()


@app.on_event("shutdown")
def stop_local_workers() -> None:
    auto_director_worker.stop()


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "ai-narrative-world-engine"}
