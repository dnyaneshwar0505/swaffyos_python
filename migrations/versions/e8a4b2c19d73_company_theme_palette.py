"""company theme_mode and brand_palette_json

Revision ID: e8a4b2c19d73
Revises: df5ba2937f47
Create Date: 2026-12-17 12:20:00.000000

"""
from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = 'e8a4b2c19d73'
down_revision = 'df5ba2937f47'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('company_settings', schema=None) as batch_op:
        batch_op.add_column(sa.Column('theme_mode', sa.String(length=20), server_default='standard', nullable=False))
        batch_op.add_column(sa.Column('brand_palette_json', sa.JSON(), server_default=sa.text("'{}'"), nullable=False))


def downgrade():
    with op.batch_alter_table('company_settings', schema=None) as batch_op:
        batch_op.drop_column('brand_palette_json')
        batch_op.drop_column('theme_mode')
