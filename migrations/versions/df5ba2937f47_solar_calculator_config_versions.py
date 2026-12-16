"""solar calculator config versions

Revision ID: df5ba2937f47
Revises: ac9e17e9c092
Create Date: 2026-12-17 02:29:06.091578

"""
from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = 'df5ba2937f47'
down_revision = 'ac9e17e9c092'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'solar_calculator_config_versions',
        sa.Column('id', sa.Uuid(), nullable=False),
        sa.Column('company_id', sa.Uuid(), nullable=False),
        sa.Column('version_number', sa.Integer(), nullable=False),
        sa.Column('effective_from', sa.Date(), nullable=False),
        sa.Column('valid_until', sa.Date(), nullable=True),
        sa.Column('policy_source_note', sa.String(length=300), nullable=False),
        sa.Column('is_verified', sa.Boolean(), nullable=False),
        sa.Column('config_json', sa.JSON(), nullable=False),
        sa.Column('change_notes', sa.String(length=400), nullable=False),
        sa.Column('updated_by_id', sa.Uuid(), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(['company_id'], ['companies.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['updated_by_id'], ['auth_users.id'], ondelete='SET NULL'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('company_id', 'version_number', name='uq_solar_calc_cfg_company_ver'),
    )
    with op.batch_alter_table('solar_calculator_config_versions', schema=None) as batch_op:
        batch_op.create_index('ix_solar_calc_cfg_company_eff', ['company_id', 'effective_from'], unique=False)

    with op.batch_alter_table('solar_calculations', schema=None) as batch_op:
        batch_op.add_column(sa.Column('config_version_id', sa.Uuid(), nullable=True))
        batch_op.create_foreign_key(
            'fk_solar_calc_config_version_id',
            'solar_calculator_config_versions',
            ['config_version_id'],
            ['id'],
            ondelete='SET NULL',
        )


def downgrade():
    with op.batch_alter_table('solar_calculations', schema=None) as batch_op:
        batch_op.drop_constraint('fk_solar_calc_config_version_id', type_='foreignkey')
        batch_op.drop_column('config_version_id')

    with op.batch_alter_table('solar_calculator_config_versions', schema=None) as batch_op:
        batch_op.drop_index('ix_solar_calc_cfg_company_eff')

    op.drop_table('solar_calculator_config_versions')
