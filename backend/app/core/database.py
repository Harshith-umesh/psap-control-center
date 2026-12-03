from sqlalchemy.ext.asyncio import (
    create_async_engine, AsyncSession, async_sessionmaker
)
from sqlalchemy.exc import OperationalError, ProgrammingError
from sqlalchemy.orm import declarative_base
from sqlalchemy import event, select, text, update

from app.core.config import settings
from app.utils.logger import create_logger

logger = create_logger("Database")

# Create engine with SQLite-specific settings
connect_args = {}
if settings.DATABASE_URL.startswith("sqlite"):
    connect_args["check_same_thread"] = False
    connect_args["timeout"] = 30

_pool_kwargs = {}
if not settings.DATABASE_URL.startswith("sqlite"):
    _pool_kwargs = {"pool_size": 20, "max_overflow": 10}

engine = create_async_engine(
    settings.DATABASE_URL,
    echo=False,
    connect_args=connect_args,
    pool_pre_ping=True,
    **_pool_kwargs,
)



# Enable SQLite WAL mode, busy timeout, and foreign keys
@event.listens_for(engine.sync_engine, "connect")
def set_sqlite_pragma(dbapi_connection, connection_record):  # noqa: ARG001
    if settings.DATABASE_URL.startswith("sqlite"):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA busy_timeout=10000")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()


AsyncSessionLocal = async_sessionmaker(
    engine,
    class_=AsyncSession,
    expire_on_commit=False,
    autocommit=False,
    autoflush=False
)

Base = declarative_base()


async def get_db():
    async with AsyncSessionLocal() as session:
        yield session



_MIGRATIONS = [
    ("clusters", "gpu_type", "VARCHAR(255)"),
    ("clusters", "gpu_allocation_mode", "VARCHAR(20)"),
    ("reservations", "reservation_type", "VARCHAR(20) NOT NULL DEFAULT 'cluster'"),
    ("reservations", "gpu_count", "INTEGER"),
    ("reservations", "enforcement_namespace", "VARCHAR(255)"),
    ("reservations", "enforcement_status", "VARCHAR(50)"),
    ("reservations", "enforce_isolation", "BOOLEAN NOT NULL DEFAULT FALSE"),
    ("reservations", "priority", "VARCHAR(20) NOT NULL DEFAULT 'normal'"),
    ("reservations", "pending_modification", "TEXT"),
    ("reservations", "modification_requested_by", "VARCHAR(255)"),
    ("reservations", "modification_requested_at", "TIMESTAMP"),
    ("clusters", "provider", "VARCHAR(20) NOT NULL DEFAULT 'ibm'"),
    ("clusters", "infra_id", "VARCHAR(100)"),
    ("instance_type_rates", "is_estimated", "BOOLEAN NOT NULL DEFAULT FALSE"),
    ("fournos_jobs", "namespace", "VARCHAR(63)"),
    ("fournos_jobs", "is_lock", "BOOLEAN NOT NULL DEFAULT FALSE"),
    ("fournos_jobs", "stages", "JSONB"),
    ("fournos_jobs", "stage_snapshot_attempts", "INTEGER NOT NULL DEFAULT 0"),
    ("fournos_jobs", "stage_snapshot_attempted_at", "TIMESTAMP WITH TIME ZONE"),
    ("fournos_jobs", "failure_outcome", "VARCHAR(50)"),
    ("fournos_jobs", "failure_summary", "JSONB"),
    ("fournos_jobs", "failure_enrichment_state", "VARCHAR(50) NOT NULL DEFAULT 'pending'"),
    ("fournos_jobs", "failure_enrichment_attempts", "INTEGER NOT NULL DEFAULT 0"),
    ("fournos_jobs", "failure_enrichment_attempted_at", "TIMESTAMP WITH TIME ZONE"),
    ("fournos_jobs", "requester_subject", "VARCHAR(255)"),
    ("fournos_jobs", "requester_email", "VARCHAR(255)"),
    ("fournos_jobs", "requester_name", "VARCHAR(255)"),
    ("fournos_jobs", "auth_provider", "VARCHAR(50)"),
    ("fournos_jobs", "source_repository", "VARCHAR(255)"),
    ("fournos_jobs", "source_pr_number", "INTEGER"),
    ("fournos_jobs", "source_pr_url", "VARCHAR(1024)"),
    ("fournos_jobs", "source_head_branch", "VARCHAR(255)"),
    ("fournos_jobs", "source_requested_sha", "VARCHAR(64)"),
    ("fournos_jobs", "source_resolved_sha", "VARCHAR(64)"),
    ("fournos_jobs", "cpt_run_id", "VARCHAR(36)"),
    ("fournos_jobs", "cpt_group_id", "VARCHAR(24)"),
    ("fournos_jobs", "cpt_run_metadata", "JSONB NOT NULL DEFAULT '{}'"),
    ("fournos_jobs", "cpt_stop_requested_at", "TIMESTAMP WITH TIME ZONE"),
    ("fournos_jobs", "cpt_stop_message", "TEXT NOT NULL DEFAULT ''"),
    ("fournos_jobs", "forge_execution", "JSONB"),
    ("fournos_jobs", "forge_provenance_state", "VARCHAR(50) NOT NULL DEFAULT 'pending'"),
    ("fournos_jobs", "forge_provenance_attempts", "INTEGER NOT NULL DEFAULT 0"),
    ("fournos_jobs", "forge_provenance_attempted_at", "TIMESTAMP WITH TIME ZONE"),
    ("reservations", "created_by_subject", "VARCHAR(255)"),
    ("reservations", "created_by_email", "VARCHAR(255)"),
    ("reservations", "created_by_name", "VARCHAR(255)"),
    ("reservations", "created_by_provider", "VARCHAR(50)"),
    ("fournos_cpt_run_job_archive", "cpt_group_id", "VARCHAR(24)"),
]


async def _run_migrations(conn):
    """Add new columns to existing tables. Idempotent — silently skips columns that already exist."""
    is_pg = settings.DATABASE_URL.startswith("postgresql")
    for table, column, col_type in _MIGRATIONS:
        try:
            if is_pg:
                await conn.execute(text("SAVEPOINT migration_sp"))
            await conn.execute(text(
                f"ALTER TABLE {table} ADD COLUMN {column} {col_type}"
            ))
            if is_pg:
                await conn.execute(text("RELEASE SAVEPOINT migration_sp"))
            logger.info(f"Migration: added {table}.{column}")
        except (OperationalError, ProgrammingError) as e:
            err_msg = str(e).lower()
            if "duplicate column" in err_msg or "already exists" in err_msg:
                if is_pg:
                    await conn.execute(
                        text("ROLLBACK TO SAVEPOINT migration_sp")
                    )
            else:
                logger.error(
                    f"Migration failed for {table}.{column}: {e}"
                )
                raise

    await _migrate_cluster_costs_multi_month(conn, is_pg)
    await _create_missing_indexes(conn, is_pg)


# Indexes added after the tables already existed in deployed DBs — plain
# `Base.metadata.create_all` only creates missing *tables*, not indexes on
# existing ones, so these need to be created explicitly (and idempotently,
# via IF NOT EXISTS which both sqlite and postgres support).
_INDEXES = [
    ("ix_fournos_jobs_completed", "fournos_jobs", "completed_at"),
    (
        "ix_fournos_jobs_effective_date",
        "fournos_jobs",
        "COALESCE(completed_at, created_at)",
    ),
    ("ix_fournos_jobs_trigger_type", "fournos_jobs", "trigger_type"),
    ("ix_fournos_jobs_requester_subject", "fournos_jobs", "requester_subject"),
    ("ix_fournos_jobs_requester_email", "fournos_jobs", "requester_email"),
    ("ix_fournos_jobs_source_repository", "fournos_jobs", "source_repository"),
    ("ix_fournos_jobs_source_repository_lower", "fournos_jobs", "LOWER(source_repository)"),
    ("ix_fournos_jobs_source_pr_number", "fournos_jobs", "source_pr_number"),
    ("ix_fournos_jobs_source_requested_sha", "fournos_jobs", "source_requested_sha"),
    ("ix_fournos_jobs_source_resolved_sha", "fournos_jobs", "source_resolved_sha"),
    (
        "ix_fournos_jobs_cpt_run_created",
        "fournos_jobs",
        "cpt_run_id, created_at",
    ),
    ("ix_fournos_jobs_cpt_group_created", "fournos_jobs", "cpt_group_id, created_at"),
    ("ix_fournos_cpt_archive_group_created", "fournos_cpt_run_job_archive", "cpt_group_id, created_at"),
    ("ix_fournos_jobs_failure_outcome", "fournos_jobs", "failure_outcome"),
    (
        "ix_fournos_jobs_source_pr",
        "fournos_jobs",
        "source_repository, source_pr_number",
    ),
    ("ix_reservations_created_by_subject", "reservations", "created_by_subject"),
    ("ix_reservations_created_by_email", "reservations", "created_by_email"),
    ("ix_fournos_jobs_history", "fournos_jobs", "status, is_lock, trigger_type, completed_at"),
]

# PostgreSQL-only indexes for the richer History query contract. Full-text
# search deliberately excludes owner/requester identity; those fields use a
# separate authenticated-only vector so public callers cannot probe them.
_POSTGRES_INDEX_DDLS = [
    """
    CREATE INDEX IF NOT EXISTS ix_fournos_jobs_public_search_gin
    ON fournos_jobs USING GIN (
      to_tsvector(
        'simple',
        COALESCE(name, '') || ' ' ||
        COALESCE(project, '') || ' ' ||
        COALESCE(cluster, '') || ' ' ||
        COALESCE(pipeline, '') || ' ' ||
        COALESCE(preset, '') || ' ' ||
        COALESCE(source_repository, '') || ' ' ||
        COALESCE(source_pr_url, '') || ' ' ||
        COALESCE(source_head_branch, '') || ' ' ||
        COALESCE(source_requested_sha, '') || ' ' ||
        COALESCE(source_resolved_sha, '') || ' ' ||
        COALESCE(status, '') || ' ' ||
        COALESCE(failure_outcome, '')
      )
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS ix_fournos_jobs_identity_search_gin
    ON fournos_jobs USING GIN (
      to_tsvector(
        'simple',
        COALESCE(owner, '') || ' ' ||
        COALESCE(requester_name, '') || ' ' ||
        COALESCE(requester_email, '')
      )
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS ix_fournos_jobs_tags_gin
    ON fournos_jobs USING GIN (tags)
    """,
    """
    CREATE INDEX IF NOT EXISTS ix_fournos_jobs_forge_version_prefix
    ON fournos_jobs (
      LOWER(CAST(forge_execution #>> '{gitVersions,0,version}' AS TEXT))
      text_pattern_ops
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS ix_fournos_jobs_forge_digest_prefix
    ON fournos_jobs (
      LOWER(
        split_part(
          CAST(forge_execution #>> '{images,0,imageID}' AS TEXT),
          '@', 2
        )
      ) text_pattern_ops
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS ix_fournos_jobs_requested_sha_prefix
    ON fournos_jobs (LOWER(source_requested_sha) text_pattern_ops)
    """,
    """
    CREATE INDEX IF NOT EXISTS ix_fournos_jobs_resolved_sha_prefix
    ON fournos_jobs (LOWER(source_resolved_sha) text_pattern_ops)
    """,
]


async def _create_missing_indexes(conn, is_pg: bool):
    for index_name, table, columns in _INDEXES:
        try:
            await conn.execute(text(
                f"CREATE INDEX IF NOT EXISTS {index_name} ON {table} ({columns})"
            ))
        except (OperationalError, ProgrammingError) as e:
            logger.error(f"Index creation failed for {index_name}: {e}")
            raise
    if is_pg:
        for ddl in _POSTGRES_INDEX_DDLS:
            try:
                await conn.execute(text(ddl))
            except (OperationalError, ProgrammingError) as e:
                logger.error(f"PostgreSQL History index creation failed: {e}")
                raise


async def _migrate_cluster_costs_multi_month(conn, is_pg: bool):
    """Recreate cluster_costs table for multi-month support (one row per cluster per month).
    Old data is ephemeral (derived from CSVs) so safe to drop."""
    result = await conn.execute(text(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='cluster_costs'"
        if not is_pg else
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_name='cluster_costs' AND column_name='prior_billing_month'"
    ))
    row = result.fetchone()
    if not row:
        return
    has_old_schema = ("prior_billing_month" in (row[0] or "")) if not is_pg else True
    if not has_old_schema:
        return
    logger.info("Migration: recreating cluster_costs for multi-month support")
    try:
        await conn.execute(text("DROP TABLE IF EXISTS cluster_costs"))
        from app.models.cluster_cost import ClusterCost
        await conn.run_sync(lambda sync_conn: ClusterCost.__table__.create(sync_conn, checkfirst=True))
    except Exception as e:
        logger.error(f"cluster_costs multi-month migration failed: {e}")
        raise


async def _normalize_status_values(conn):
    """Fix legacy UPPERCASE status values to lowercase."""
    for old, new in [
        ("PENDING", "pending"), ("SCHEDULED", "scheduled"),
        ("ACTIVE", "active"), ("COMPLETED", "completed"),
        ("CANCELLED", "cancelled"), ("DENIED", "denied"),
    ]:
        result = await conn.execute(
            text("UPDATE reservations SET status = :new WHERE status = :old"),
            {"new": new, "old": old},
        )
        if result.rowcount:
            logger.info(f"Normalized {result.rowcount} reservations from {old} -> {new}")


async def init_db():
    from app.models.account_connection import AccountConnection  # noqa: F401
    from app.models.cluster import Cluster  # noqa: F401
    from app.models.reservation import Reservation  # noqa: F401
    from app.models.user import User  # noqa: F401
    from app.models.user_identity import UserIdentity  # noqa: F401
    from app.models.gpu_pod_history import GpuPodHistory  # noqa: F401
    from app.models.setting import Setting  # noqa: F401
    from app.models.user_preference import UserPreference  # noqa: F401
    from app.models.cluster_cost import ClusterCost  # noqa: F401
    from app.models.node_history import NodeHistory  # noqa: F401
    from app.models.instance_type_rate import InstanceTypeRate  # noqa: F401
    from app.models.cost_snapshot import CostSnapshot  # noqa: F401
    from app.models.rhaiis_report import RhaiisReport  # noqa: F401
    from app.models.fournos_job import (  # noqa: F401
        FournosCptRunJobArchive,
        FournosHistoryPreference,
        FournosJob,
        FournosJobEvent,
        FournosJobGroupMembership,
        FournosJobWorkItem,
        FournosRunGroup,
    )
    from app.services.cpt_run_views import cpt_group_id

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        await _run_migrations(conn)
        await _normalize_status_values(conn)

        # Backfill the indexed CPT group key once for rows created before this
        # column existed. Later reads can page through the narrow group key and
        # fetch only the selected group records.
        for model, id_column, run_column, metadata_column in (
            (
                FournosJob,
                FournosJob.id,
                FournosJob.cpt_run_id,
                FournosJob.cpt_run_metadata,
            ),
            (
                FournosCptRunJobArchive,
                FournosCptRunJobArchive.id,
                FournosCptRunJobArchive.run_id,
                FournosCptRunJobArchive.cpt_run_metadata,
            ),
        ):
            rows = await conn.execute(
                select(id_column, metadata_column).where(
                    model.cpt_group_id.is_(None),
                    run_column.is_not(None),
                    metadata_column.is_not(None),
                )
            )
            for row_id, metadata in rows.all():
                group_id = cpt_group_id(metadata or {})
                if group_id:
                    await conn.execute(
                        update(model)
                        .where(id_column == row_id)
                        .values(cpt_group_id=group_id)
                    )
