from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class AutoDirectorRunCreatePayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    inspiration: str = Field(default="", max_length=12000)
    name: str | None = Field(default=None, max_length=200)
    genre: str = ""
    audience: str = ""
    target_chapters: int = Field(default=10, ge=1, le=100000)
    target_words_per_chapter: int = Field(default=3000, ge=500, le=20000)
    pov: str = "THIRD_PERSON_LIMITED"
    pov_character_id: str | None = None
    tone: str = ""
    max_chapters: int | None = Field(default=None, ge=1, le=100000)
    max_repairs: int = Field(default=2, ge=0, le=2)
    # A caller may explicitly pass zero to opt out of the token limit.
    max_tokens: int = Field(default=100000, ge=0, le=10000000)
    max_retries: int = Field(default=2, ge=0, le=10)
    require_direction_confirmation: bool = True
    idempotency_key: str | None = Field(default=None, max_length=200)


class DirectionSelectionPayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    direction_index: int | None = Field(default=None, ge=0, le=2)
    direction: dict[str, Any] | None = None


class AutoDirectorResumePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    max_tokens: int | None = Field(default=None, ge=1, le=100000000)
    max_repairs: int | None = Field(default=None, ge=0, le=2)
    max_retries: int | None = Field(default=None, ge=0, le=10)
    chapter_continuation_guidance: str | None = Field(default=None, min_length=1, max_length=4000)
    allow_unresolved_world_resolution: bool | None = None


class AuthorGuidedRunRetryPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    authorization: Literal["MODEL_OUTPUT_INVALID"]


class AuthorGuidedRunCreatePayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    title: str | None = Field(default=None, max_length=300)
    theme: str | None = Field(default=None, max_length=4000)
    premise: str | None = Field(default=None, max_length=12000)
    ending_direction: str | None = Field(default=None, max_length=12000)
    protagonist_contract: dict[str, Any] = Field(default_factory=dict)
    pov_character_id: str | None = None
    global_plot_direction: str | None = Field(default=None, max_length=12000)
    global_required_events: list[Any] = Field(default_factory=list)
    global_forbidden_events: list[Any] = Field(default_factory=list)
    style_contract: dict[str, Any] = Field(default_factory=dict)
    author_locked_constraints: list[Any] = Field(default_factory=list)
    length_policy: dict[str, Any] = Field(default_factory=dict)
    estimated_chapters: int | None = Field(default=None, ge=1)
    estimated_volumes: int | None = Field(default=None, ge=1)
    operational_run_chapter_budget: int | None = Field(default=20, ge=1, le=100)
    operational_token_budget: int | None = Field(default=100000, ge=1, le=10000000)
    continuous_chapter_progression: bool = False
    # Book-level opt-in.  A completed volume is sealed before the same
    # durable run is allowed to enter the next volume.
    auto_cross_volume: bool = False
    volume: dict[str, Any] = Field(default_factory=dict)
    window_size: int = Field(default=5, ge=1, le=10)
    author_note: str | None = Field(default=None, max_length=4000)
    idempotency_key: str | None = Field(default=None, max_length=200)


class AuthorGuidancePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    author_note: str = Field(min_length=1, max_length=4000)
    author_locked_constraints: list[Any] = Field(default_factory=list)
    author_override_reason: str | None = Field(default=None, max_length=4000)
    affected_scope: str = Field(default="WINDOW", max_length=40)
    requires_replan: bool = False


class AuthorCharacterPayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    name: str = Field(min_length=1, max_length=200)
    profile: dict[str, Any] = Field(default_factory=dict)
    personality: dict[str, Any] = Field(default_factory=dict)
    goals: dict[str, Any] = Field(default_factory=dict)
    abilities: list[Any] = Field(default_factory=list)
    relationships: dict[str, Any] = Field(default_factory=dict)
    secrets: list[Any] = Field(default_factory=list)


class PlotDirectionPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    global_plot_direction: str = Field(min_length=1, max_length=12000)
    author_note: str | None = Field(default=None, max_length=4000)
    author_locked_constraints: list[Any] = Field(default_factory=list)
    requires_replan: bool = True


class VolumeContractUpdatePayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    title: str | None = Field(default=None, max_length=300)
    volume_goal: str | None = Field(default=None, max_length=12000)
    core_conflict: str | None = Field(default=None, max_length=12000)
    target_closing_state: dict[str, Any] | None = None
    completion_conditions: list[Any] | None = None
    required_events: list[Any] | None = None
    forbidden_events: list[Any] | None = None
    allowed_reveals: list[Any] | None = None
    forbidden_reveals: list[Any] | None = None
    author_note: str = Field(min_length=1, max_length=4000)


class VolumeActionPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reason: str | None = Field(default=None, max_length=4000)
    author_confirmed: bool = False


class AuthorControlReturnPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirmation: Literal["RETURN_CONTROL_TO_AUTOMATION"]


class BookAutomationSettingsPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    auto_cross_volume: bool


class VolumeContinuePayload(BaseModel):
    model_config = ConfigDict(extra="allow")
    author_note: str | None = Field(default=None, max_length=4000)
    window_size: int | None = Field(default=None, ge=1, le=10)
    operational_token_budget: int | None = Field(default=None, ge=1, le=10000000)


AUTHOR_GUIDED_WORLD_RESOLUTION_CONTRACT_VERSION = "author-guided-world-resolution.v1"


class AuthorGuidedWorldInformationResolutionPayload(BaseModel):
    """One-shot author decision for the exact unresolved chapter-world turn."""

    model_config = ConfigDict(extra="forbid")
    contract_version: str | None = None
    decision: Literal["PRESERVE_UNRESOLVED_NOOP"]
    chapter_number: int = Field(ge=1, le=100000)
    branch_id: str = Field(min_length=1, max_length=120)
    autonomous_run_id: str = Field(min_length=1, max_length=120)
    performance_id: str = Field(min_length=1, max_length=120)
    performance_turn_id: str = Field(min_length=1, max_length=120)
    turn_sequence: int | None = Field(default=None, ge=1, le=1000000)
    expected_checkpoint_id: str = Field(min_length=1, max_length=120)
    expected_branch_fingerprint: str = Field(min_length=1, max_length=200)
    expected_resolution_fingerprint: str = Field(min_length=1, max_length=200)
    chapter_guidance: str = Field(min_length=1, max_length=4000)
