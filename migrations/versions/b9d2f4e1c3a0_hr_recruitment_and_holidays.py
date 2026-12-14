"""hr_recruitment_and_holidays

Revision ID: b9d2f4e1c3a0
Revises: a8c4e21b9d10
Create Date: 2026-12-15 03:20:00.000000

"""
from alembic import op
import sqlalchemy as sa


revision = 'b9d2f4e1c3a0'
down_revision = 'a8c4e21b9d10'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'hr_job_openings',
        sa.Column('id', sa.Uuid(), nullable=False),
        sa.Column('company_id', sa.Uuid(), nullable=False),
        sa.Column('job_code', sa.String(length=40), nullable=False),
        sa.Column('title', sa.String(length=160), nullable=False),
        sa.Column('department_id', sa.Uuid(), nullable=True),
        sa.Column('employment_type', sa.String(length=24), nullable=False),
        sa.Column('location', sa.String(length=120), nullable=False),
        sa.Column('openings_count', sa.Integer(), nullable=False),
        sa.Column('min_salary_inr', sa.Numeric(precision=14, scale=2), nullable=False),
        sa.Column('max_salary_inr', sa.Numeric(precision=14, scale=2), nullable=False),
        sa.Column('status', sa.String(length=24), nullable=False),
        sa.Column('notes', sa.String(length=500), nullable=False),
        sa.Column('created_by_id', sa.Uuid(), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(['company_id'], ['companies.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['created_by_id'], ['auth_users.id'], ondelete='SET NULL'),
        sa.ForeignKeyConstraint(['department_id'], ['hr_departments.id'], ondelete='SET NULL'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('company_id', 'job_code', name='uq_hr_job_company_code'),
    )
    with op.batch_alter_table('hr_job_openings', schema=None) as batch_op:
        batch_op.create_index('ix_hr_jobs_company_status', ['company_id', 'status'], unique=False)

    op.create_table(
        'hr_candidates',
        sa.Column('id', sa.Uuid(), nullable=False),
        sa.Column('company_id', sa.Uuid(), nullable=False),
        sa.Column('job_opening_id', sa.Uuid(), nullable=False),
        sa.Column('full_name', sa.String(length=120), nullable=False),
        sa.Column('email', sa.String(length=254), nullable=False),
        sa.Column('phone', sa.String(length=20), nullable=False),
        sa.Column('stage', sa.String(length=24), nullable=False),
        sa.Column('experience_years', sa.Numeric(precision=4, scale=1), nullable=False),
        sa.Column('expected_ctc_inr', sa.Numeric(precision=14, scale=2), nullable=False),
        sa.Column('source', sa.String(length=60), nullable=False),
        sa.Column('interview_date', sa.Date(), nullable=True),
        sa.Column('notes', sa.String(length=500), nullable=False),
        sa.Column('hired_employee_id', sa.Uuid(), nullable=True),
        sa.Column('created_by_id', sa.Uuid(), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(['company_id'], ['companies.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['created_by_id'], ['auth_users.id'], ondelete='SET NULL'),
        sa.ForeignKeyConstraint(['hired_employee_id'], ['hr_employees.id'], ondelete='SET NULL'),
        sa.ForeignKeyConstraint(['job_opening_id'], ['hr_job_openings.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
    )
    with op.batch_alter_table('hr_candidates', schema=None) as batch_op:
        batch_op.create_index('ix_hr_candidates_company_stage', ['company_id', 'stage'], unique=False)

    op.create_table(
        'hr_holidays',
        sa.Column('id', sa.Uuid(), nullable=False),
        sa.Column('company_id', sa.Uuid(), nullable=False),
        sa.Column('holiday_date', sa.Date(), nullable=False),
        sa.Column('name', sa.String(length=120), nullable=False),
        sa.Column('holiday_type', sa.String(length=24), nullable=False),
        sa.Column('notes', sa.String(length=300), nullable=False),
        sa.Column('created_by_id', sa.Uuid(), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(['company_id'], ['companies.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['created_by_id'], ['auth_users.id'], ondelete='SET NULL'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('company_id', 'holiday_date', 'name', name='uq_hr_holiday_company_date_name'),
    )


def downgrade():
    op.drop_table('hr_holidays')
    with op.batch_alter_table('hr_candidates', schema=None) as batch_op:
        batch_op.drop_index('ix_hr_candidates_company_stage')
    op.drop_table('hr_candidates')
    with op.batch_alter_table('hr_job_openings', schema=None) as batch_op:
        batch_op.drop_index('ix_hr_jobs_company_status')
    op.drop_table('hr_job_openings')
