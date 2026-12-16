"""inventory_module_complete

Revision ID: ac9e17e9c092
Revises: b9d2f4e1c3a0
Create Date: 2026-12-17 01:35:00.000000

"""
from alembic import op
import sqlalchemy as sa


revision = 'ac9e17e9c092'
down_revision = 'b9d2f4e1c3a0'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('suppliers', schema=None) as batch_op:
        batch_op.add_column(sa.Column('supplier_category', sa.String(length=40), server_default='distributor', nullable=False))
        batch_op.add_column(sa.Column('products_supplied', sa.String(length=400), server_default='', nullable=False))

    with op.batch_alter_table('company_products', schema=None) as batch_op:
        batch_op.add_column(sa.Column('min_stock_level', sa.Numeric(precision=14, scale=3), server_default='0', nullable=False))
        batch_op.add_column(sa.Column('reorder_level', sa.Numeric(precision=14, scale=3), server_default='0', nullable=False))
        batch_op.add_column(sa.Column('suggested_reorder_qty', sa.Numeric(precision=14, scale=3), server_default='0', nullable=False))

    with op.batch_alter_table('inventory_balances', schema=None) as batch_op:
        batch_op.add_column(sa.Column('min_stock_level', sa.Numeric(precision=14, scale=3), server_default='0', nullable=False))
        batch_op.add_column(sa.Column('max_stock_level', sa.Numeric(precision=14, scale=3), server_default='0', nullable=False))
        batch_op.add_column(sa.Column('suggested_reorder_qty', sa.Numeric(precision=14, scale=3), server_default='0', nullable=False))
        batch_op.add_column(sa.Column('preferred_supplier_id', sa.Uuid(), nullable=True))
        batch_op.create_foreign_key('fk_inv_bal_pref_supplier_id', 'suppliers', ['preferred_supplier_id'], ['id'], ondelete='SET NULL')

    with op.batch_alter_table('inventory_serial_numbers', schema=None) as batch_op:
        batch_op.add_column(sa.Column('installed_on', sa.Date(), nullable=True))
        batch_op.add_column(sa.Column('warranty_starts_on', sa.Date(), nullable=True))

    with op.batch_alter_table('inventory_transfers', schema=None) as batch_op:
        batch_op.add_column(sa.Column('requested_by_id', sa.Uuid(), nullable=True))
        batch_op.add_column(sa.Column('requested_at', sa.DateTime(timezone=True), nullable=True))
        batch_op.create_foreign_key('fk_inv_transfers_requested_by_id', 'auth_users', ['requested_by_id'], ['id'], ondelete='SET NULL')

    with op.batch_alter_table('project_material_reservations', schema=None) as batch_op:
        batch_op.add_column(sa.Column('damaged_qty', sa.Numeric(precision=14, scale=3), server_default='0', nullable=False))
        batch_op.add_column(sa.Column('unit_of_measure', sa.String(length=24), server_default='piece', nullable=False))
        batch_op.add_column(sa.Column('material_cost_inr', sa.Numeric(precision=14, scale=2), server_default='0', nullable=False))
        batch_op.add_column(sa.Column('notes', sa.String(length=400), server_default='', nullable=False))

    with op.batch_alter_table('purchase_orders', schema=None) as batch_op:
        batch_op.add_column(sa.Column('delivery_address', sa.String(length=400), server_default='', nullable=False))
        batch_op.add_column(sa.Column('sent_by_id', sa.Uuid(), nullable=True))
        batch_op.add_column(sa.Column('sent_at', sa.DateTime(timezone=True), nullable=True))
        batch_op.create_foreign_key('fk_po_sent_by_id', 'auth_users', ['sent_by_id'], ['id'], ondelete='SET NULL')

    with op.batch_alter_table('goods_receipt_lines', schema=None) as batch_op:
        batch_op.add_column(sa.Column('damaged_qty', sa.Numeric(precision=14, scale=3), server_default='0', nullable=False))


def downgrade():
    with op.batch_alter_table('goods_receipt_lines', schema=None) as batch_op:
        batch_op.drop_column('damaged_qty')

    with op.batch_alter_table('purchase_orders', schema=None) as batch_op:
        batch_op.drop_constraint('fk_po_sent_by_id', type_='foreignkey')
        batch_op.drop_column('sent_at')
        batch_op.drop_column('sent_by_id')
        batch_op.drop_column('delivery_address')

    with op.batch_alter_table('project_material_reservations', schema=None) as batch_op:
        batch_op.drop_column('notes')
        batch_op.drop_column('material_cost_inr')
        batch_op.drop_column('unit_of_measure')
        batch_op.drop_column('damaged_qty')

    with op.batch_alter_table('inventory_transfers', schema=None) as batch_op:
        batch_op.drop_constraint('fk_inv_transfers_requested_by_id', type_='foreignkey')
        batch_op.drop_column('requested_at')
        batch_op.drop_column('requested_by_id')

    with op.batch_alter_table('inventory_serial_numbers', schema=None) as batch_op:
        batch_op.drop_column('warranty_starts_on')
        batch_op.drop_column('installed_on')

    with op.batch_alter_table('inventory_balances', schema=None) as batch_op:
        batch_op.drop_constraint('fk_inv_bal_pref_supplier_id', type_='foreignkey')
        batch_op.drop_column('preferred_supplier_id')
        batch_op.drop_column('suggested_reorder_qty')
        batch_op.drop_column('max_stock_level')
        batch_op.drop_column('min_stock_level')

    with op.batch_alter_table('company_products', schema=None) as batch_op:
        batch_op.drop_column('suggested_reorder_qty')
        batch_op.drop_column('reorder_level')
        batch_op.drop_column('min_stock_level')

    with op.batch_alter_table('suppliers', schema=None) as batch_op:
        batch_op.drop_column('products_supplied')
        batch_op.drop_column('supplier_category')
