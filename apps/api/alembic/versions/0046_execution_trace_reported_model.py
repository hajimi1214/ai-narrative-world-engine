"""Record provider-reported model IDs on execution traces."""

from alembic import op
import sqlalchemy as sa


revision = "0046_execution_trace_reported_model"
down_revision = "0045_chapter_world_branches"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "execution_traces",
        sa.Column("reported_model", sa.String(length=200), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("execution_traces", "reported_model")
