"""multi_tenant_rbac_portals

Revision ID: a8c4e21b9d10
Revises: f39ab6ce299e
Create Date: 2026-12-14 20:25:00.000000

"""
from alembic import context, op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = 'a8c4e21b9d10'
down_revision = 'f39ab6ce299e'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'roles',
        sa.Column('id', sa.Uuid(), nullable=False),
        sa.Column('company_id', sa.Uuid(), nullable=True),
        sa.Column('name', sa.String(length=80), nullable=False),
        sa.Column('slug', sa.String(length=64), nullable=False),
        sa.Column('description', sa.String(length=300), server_default='', nullable=False),
        sa.Column('color', sa.String(length=16), server_default='#0ea5e9', nullable=False),
        sa.Column('permissions_json', sa.JSON(), nullable=False),
        sa.Column('portals_json', sa.JSON(), nullable=False),
        sa.Column('is_system', sa.Boolean(), server_default=sa.text('0'), nullable=False),
        sa.Column('is_deleted', sa.Boolean(), server_default=sa.text('0'), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(['company_id'], ['companies.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('company_id', 'slug', name='uq_roles_company_slug'),
    )
    with op.batch_alter_table('roles', schema=None) as batch_op:
        batch_op.create_index('ix_roles_company_active', ['company_id', 'is_deleted'], unique=False)

    op.create_table(
        'user_notifications',
        sa.Column('id', sa.Uuid(), nullable=False),
        sa.Column('company_id', sa.Uuid(), nullable=False),
        sa.Column('user_id', sa.Uuid(), nullable=False),
        sa.Column('portal', sa.String(length=32), server_default='admin', nullable=False),
        sa.Column('title', sa.String(length=160), nullable=False),
        sa.Column('message', sa.String(length=400), server_default='', nullable=False),
        sa.Column('href', sa.String(length=300), server_default='', nullable=False),
        sa.Column('is_read', sa.Boolean(), server_default=sa.text('0'), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(['company_id'], ['companies.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['user_id'], ['auth_users.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
    )
    with op.batch_alter_table('user_notifications', schema=None) as batch_op:
        batch_op.create_index(
            'ix_user_notifications_company_user_read',
            ['company_id', 'user_id', 'is_read', 'created_at'],
            unique=False,
        )

    with op.batch_alter_table('auth_users', schema=None) as batch_op:
        batch_op.add_column(sa.Column('is_super_admin', sa.Boolean(), server_default=sa.text('0'), nullable=False))
        batch_op.add_column(sa.Column('default_company_id', sa.Uuid(), nullable=True))
        batch_op.create_foreign_key(
            'fk_auth_users_default_company_id',
            'companies',
            ['default_company_id'],
            ['id'],
            ondelete='SET NULL',
            use_alter=True,
        )

    with op.batch_alter_table('companies', schema=None) as batch_op:
        batch_op.add_column(sa.Column('subtitle', sa.String(length=120), server_default='OPERATIONS PLATFORM', nullable=False))
        batch_op.add_column(sa.Column('hq_location', sa.String(length=120), server_default='', nullable=False))
        batch_op.add_column(sa.Column('tagline', sa.String(length=200), server_default='CONNECTING TEAMS FASTER', nullable=False))
        batch_op.add_column(sa.Column('primary_color', sa.String(length=7), server_default='#fc012e', nullable=False))
        batch_op.add_column(sa.Column('enabled_portals_json', sa.JSON(), server_default=sa.text("'[]'"), nullable=False))
        batch_op.add_column(sa.Column('status', sa.String(length=24), server_default='active', nullable=False))
        batch_op.add_column(sa.Column('max_users', sa.Integer(), server_default='100', nullable=False))

    with op.batch_alter_table('company_memberships', schema=None) as batch_op:
        batch_op.add_column(sa.Column('role_id', sa.Uuid(), nullable=True))
        batch_op.add_column(sa.Column('permissions_json', sa.JSON(), nullable=True))
        batch_op.add_column(sa.Column('portals_json', sa.JSON(), nullable=True))
        batch_op.add_column(sa.Column('hidden_portals_json', sa.JSON(), server_default=sa.text("'[]'"), nullable=False))
        batch_op.add_column(sa.Column('hidden_pages_json', sa.JSON(), server_default=sa.text("'[]'"), nullable=False))
        batch_op.add_column(sa.Column('assigned_branch_id', sa.String(length=64), server_default='', nullable=False))
        batch_op.add_column(sa.Column('assigned_store_id', sa.String(length=64), server_default='', nullable=False))
        batch_op.add_column(sa.Column('assigned_department_id', sa.String(length=64), server_default='', nullable=False))
        batch_op.add_column(sa.Column('is_default', sa.Boolean(), server_default=sa.text('0'), nullable=False))
        batch_op.create_foreign_key(
            'fk_memberships_role_id',
            'roles',
            ['role_id'],
            ['id'],
            ondelete='SET NULL',
            use_alter=True,
        )

    with op.batch_alter_table('audit_logs', schema=None) as batch_op:
        batch_op.alter_column('company_id', existing_type=sa.Uuid(), nullable=True)
        batch_op.add_column(sa.Column('portal', sa.String(length=32), server_default='', nullable=False))

    # Non-destructive backfill for existing companies in online mode
    if not context.is_offline_mode():
        op.execute(
            "UPDATE companies SET status = CASE WHEN is_active THEN 'active' ELSE 'suspended' END"
        )
        op.execute(
            "UPDATE companies SET hq_location = COALESCE(NULLIF(city, ''), 'PUNE') WHERE hq_location = ''"
        )
        op.execute(
            "UPDATE companies SET enabled_portals_json = '[\"admin\",\"crm\",\"operations\",\"inventory\",\"finance\",\"hr\",\"support\"]'"
        )


def downgrade():
    with op.batch_alter_table('audit_logs', schema=None) as batch_op:
        batch_op.drop_column('portal')
        batch_op.alter_column('company_id', existing_type=sa.Uuid(), nullable=False)

    with op.batch_alter_table('company_memberships', schema=None) as batch_op:
        batch_op.drop_constraint('fk_memberships_role_id', type_='foreignkey')
        batch_op.drop_column('is_default')
        batch_op.drop_column('assigned_department_id')
        batch_op.drop_column('assigned_store_id')
        batch_op.drop_column('assigned_branch_id')
        batch_op.drop_column('hidden_pages_json')
        batch_op.drop_column('hidden_portals_json')
        batch_op.drop_column('portals_json')
        batch_op.drop_column('permissions_json')
        batch_op.drop_column('role_id')

    with op.batch_alter_table('companies', schema=None) as batch_op:
        batch_op.drop_column('max_users')
        batch_op.drop_column('status')
        batch_op.drop_column('enabled_portals_json')
        batch_op.drop_column('primary_color')
        batch_op.drop_column('tagline')
        batch_op.drop_column('hq_location')
        batch_op.drop_column('subtitle')

    with op.batch_alter_table('auth_users', schema=None) as batch_op:
        batch_op.drop_constraint('fk_auth_users_default_company_id', type_='foreignkey')
        batch_op.drop_column('default_company_id')
        batch_op.drop_column('is_super_admin')

    with op.batch_alter_table('user_notifications', schema=None) as batch_op:
        batch_op.drop_index('ix_user_notifications_company_user_read')
    op.drop_table('user_notifications')

    with op.batch_alter_table('roles', schema=None) as batch_op:
        batch_op.drop_index('ix_roles_company_active')
    op.drop_table('roles')
