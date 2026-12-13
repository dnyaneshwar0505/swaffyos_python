"""Finance & Accounting Backbone: Chart of Accounts, General Ledger, Bank Reconciliation, Expenses, Statements & GST/Tally Exports."""
from __future__ import annotations

import csv
import io
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any
from xml.sax.saxutils import escape as xml_escape

from sqlalchemy import func

from ..constants import ACCOUNT_TYPES, EXPENSE_CATEGORIES, INVOICE_TDS_SECTIONS, PAYMENT_MODES
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    Account,
    BankCashAccount,
    BankStatementLine,
    CompanyAccountingCounter,
    Expense,
    Invoice,
    JournalEntry,
    JournalLine,
    PaymentReceipt,
    Project,
    Supplier,
    SupplierBill,
    User,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission
from ..sockets import emit_workspace_event


class AccountingServiceError(Exception):
    pass


DEFAULT_COA: tuple[tuple[str, str, str, str], ...] = (
    ("1000", "Cash in Hand", "asset", "cash"),
    ("1010", "Bank Account", "asset", "bank"),
    ("1100", "Accounts Receivable", "asset", "receivable"),
    ("1200", "Inventory Asset", "asset", "inventory"),
    ("1300", "GST Input Tax Credit", "asset", "tax_asset"),
    ("2000", "Accounts Payable", "liability", "payable"),
    ("2050", "GRN Clearing (Unbilled)", "liability", "grn_clearing"),
    ("2100", "GST Output Payable", "liability", "tax_liability"),
    ("2150", "TDS Payable", "liability", "tax_liability"),
    ("2200", "Salaries Payable", "liability", "payroll_liability"),
    ("3000", "Owner Equity & Retained Earnings", "equity", "equity"),
    ("4000", "Solar Sales Revenue", "income", "operating_revenue"),
    ("4100", "Damage Recovery Income", "income", "other_income"),
    ("5000", "Cost of Goods Sold", "expense", "cogs"),
    ("5100", "Inventory Write-Off & Impairment", "expense", "impairment"),
    ("5110", "Inventory Audit Adjustment", "expense", "impairment"),
    ("5200", "Site & Installation Expense", "expense", "direct_expense"),
    ("5300", "Freight & Logistics Expense", "expense", "direct_expense"),
    ("5400", "Payroll Expense", "expense", "payroll"),
    ("5500", "Operating & Admin Expenses", "expense", "indirect_expense"),
)


def _r2(val: Decimal | float | int | str) -> Decimal:
    return Decimal(str(val)).quantize(Decimal("0.01"))


def ensure_default_coa_in_tx(cid: uuid.UUID) -> dict[str, Account]:
    existing = db.session.query(Account).filter_by(company_id=cid).all()
    by_code = {a.code: a for a in existing}
    created = False
    for code, name, acc_type, sub_type in DEFAULT_COA:
        if code not in by_code:
            acct = Account(
                company_id=cid,
                code=code,
                name=name,
                account_type=acc_type,
                sub_type=sub_type,
                normal_balance="debit" if acc_type in ("asset", "expense") else "credit",
                is_system=True,
                is_active=True,
            )
            db.session.add(acct)
            by_code[code] = acct
            created = True
    if created:
        db.session.flush()
    return by_code


def ensure_default_coa(cid: uuid.UUID) -> dict[str, Account]:
    with portable_atomic():
        return ensure_default_coa_in_tx(cid)


def _next_accounting_number(cid: uuid.UUID, kind: str) -> str:
    counter = db.session.execute(
        lock_select(db.select(CompanyAccountingCounter).filter_by(company_id=cid))
    ).scalar_one_or_none()
    if not counter:
        counter = CompanyAccountingCounter(company_id=cid, journal_last_number=0, expense_last_number=0)
        db.session.add(counter)
        db.session.flush()
    if kind == "journal":
        counter.journal_last_number += 1
        return f"JRN-{counter.journal_last_number:04d}"
    counter.expense_last_number += 1
    return f"EXP-{counter.expense_last_number:04d}"


def post_journal_in_tx(
    *,
    cid: uuid.UUID,
    actor_user_id: uuid.UUID | None,
    entry_date: date | None,
    reference_type: str,
    reference_id: uuid.UUID | None,
    narration: str,
    lines: list[dict[str, Any]],
) -> JournalEntry:
    """Post a balanced double-entry journal inside the caller's active transaction."""
    accounts_by_code = ensure_default_coa_in_tx(cid)
    accounts_by_id = {str(a.id): a for a in accounts_by_code.values()}

    total_dr = Decimal("0.00")
    total_cr = Decimal("0.00")
    resolved_lines: list[dict[str, Any]] = []

    for row in lines:
        acct = None
        if row.get("account_id"):
            acct = accounts_by_id.get(str(row["account_id"])) or db.session.get(Account, row["account_id"])
        elif row.get("account_code"):
            acct = accounts_by_code.get(str(row["account_code"]))
        if not acct or acct.company_id != cid:
            raise AccountingServiceError("Invalid GL account in journal line.")
        dr = _r2(row.get("debit_inr") or 0)
        cr = _r2(row.get("credit_inr") or 0)
        if dr < 0 or cr < 0 or (dr == 0 and cr == 0):
            raise AccountingServiceError("Each journal line must have a positive debit or credit.")
        total_dr += dr
        total_cr += cr
        resolved_lines.append(
            {
                "acct": acct,
                "dr": dr,
                "cr": cr,
                "project_id": row.get("project_id"),
                "customer_id": row.get("customer_id"),
                "supplier_id": row.get("supplier_id"),
                "employee_id": row.get("employee_id"),
                "desc": str(row.get("description") or "")[:240],
            }
        )

    if total_dr <= 0 or total_dr != total_cr:
        raise AccountingServiceError(f"Unbalanced journal entry: Dr {total_dr} != Cr {total_cr}.")

    eff_date = entry_date or datetime.now(timezone.utc).date()
    entry = JournalEntry(
        company_id=cid,
        entry_number=_next_accounting_number(cid, "journal"),
        entry_date=eff_date,
        fiscal_period=f"{eff_date.year:04d}-{eff_date.month:02d}",
        reference_type=reference_type[:40],
        reference_id=reference_id,
        narration=narration.strip()[:400],
        status="posted",
        total_debit_inr=total_dr,
        total_credit_inr=total_cr,
        created_by_id=actor_user_id,
    )
    db.session.add(entry)
    db.session.flush()
    for item in resolved_lines:
        db.session.add(
            JournalLine(
                company_id=cid,
                entry_id=entry.id,
                account_id=item["acct"].id,
                project_id=item["project_id"],
                customer_id=item["customer_id"],
                supplier_id=item["supplier_id"],
                employee_id=item["employee_id"],
                debit_inr=item["dr"],
                credit_inr=item["cr"],
                description=item["desc"],
            )
        )
    return entry


def reverse_journal_in_tx(
    *,
    cid: uuid.UUID,
    actor_user_id: uuid.UUID | None,
    original_entry: JournalEntry,
    reason: str = "",
    entry_date: date | None = None,
) -> JournalEntry | None:
    """Create an offsetting journal entry and mark the original entry reversed (idempotent)."""
    if original_entry.company_id != cid or original_entry.status == "reversed":
        return None
    if not original_entry.lines:
        return None
    rev_lines = [
        {
            "account_id": ln.account_id,
            "debit_inr": ln.credit_inr,
            "credit_inr": ln.debit_inr,
            "project_id": ln.project_id,
            "customer_id": ln.customer_id,
            "supplier_id": ln.supplier_id,
            "employee_id": ln.employee_id,
            "description": f"Reversal of {original_entry.entry_number}: {ln.description}"[:240],
        }
        for ln in original_entry.lines
    ]
    rev = post_journal_in_tx(
        cid=cid,
        actor_user_id=actor_user_id,
        entry_date=entry_date or datetime.now(timezone.utc).date(),
        reference_type=f"{original_entry.reference_type[:28]}_rev",
        reference_id=original_entry.reference_id,
        narration=f"Reversal of {original_entry.entry_number}" + (f" ({reason.strip()})" if reason.strip() else ""),
        lines=rev_lines,
    )
    rev.reversed_entry_id = original_entry.id
    original_entry.status = "reversed"
    return rev


def reverse_journal_entry(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    entry: JournalEntry,
    reason: str = "",
) -> JournalEntry:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    cid = uuid.UUID(ctx.company_id)
    if entry.company_id != cid:
        raise AccountingServiceError("Journal entry not found.")
    with portable_atomic():
        locked = db.session.execute(lock_select(db.select(JournalEntry).filter_by(id=entry.id, company_id=cid))).scalar_one()
        if locked.status == "reversed":
            raise AccountingServiceError("Journal entry is already reversed.")
        rev = reverse_journal_in_tx(cid=cid, actor_user_id=actor.id, original_entry=locked, reason=reason)
        if not rev:
            raise AccountingServiceError("Journal entry has no lines to reverse.")
    emit_workspace_event(ctx.company_id, "finance_updated", f"Reversed {entry.entry_number}", rev.entry_number)
    return rev


def create_account(*, ctx: WorkspaceAuthorizationContext, code: str, name: str, account_type: str, sub_type: str = "general") -> Account:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    clean_code = code.strip()[:24]
    clean_name = name.strip()[:120]
    if not clean_code or not clean_name or account_type not in dict(ACCOUNT_TYPES):
        raise AccountingServiceError("Valid account code, name, and type are required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        if db.session.query(Account).filter_by(company_id=cid, code=clean_code).first():
            raise AccountingServiceError(f"Account code {clean_code} already exists.")
        acct = Account(company_id=cid, code=clean_code, name=clean_name, account_type=account_type, sub_type=sub_type.strip()[:40] or "general")
        db.session.add(acct)
    return acct


def create_manual_journal(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    entry_date: date | None,
    narration: str,
    lines: list[dict[str, Any]],
) -> JournalEntry:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    if not narration.strip():
        raise AccountingServiceError("Journal narration is required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        entry = post_journal_in_tx(
            cid=cid,
            actor_user_id=actor.id,
            entry_date=entry_date,
            reference_type="manual",
            reference_id=None,
            narration=narration,
            lines=lines,
        )
    emit_workspace_event(ctx.company_id, "finance_updated", f"Journal {entry.entry_number}", entry.narration)
    return entry


def create_bank_cash_account(
    *,
    ctx: WorkspaceAuthorizationContext,
    account_name: str,
    account_kind: str = "bank",
    bank_name: str = "",
    account_number_masked: str = "",
    ifsc: str = "",
    opening_balance_inr: Decimal = Decimal("0.00"),
) -> BankCashAccount:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    if not account_name.strip() or account_kind not in ("bank", "cash"):
        raise AccountingServiceError("Account name and valid kind (bank/cash) required.")
    ob = _r2(max(Decimal("0.00"), opening_balance_inr))
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        coa = ensure_default_coa_in_tx(cid)
        gl_acct = coa["1000"] if account_kind == "cash" else coa["1010"]
        ba = BankCashAccount(
            company_id=cid,
            account_name=account_name.strip()[:120],
            account_kind=account_kind,
            bank_name=bank_name.strip()[:120],
            account_number_masked=account_number_masked.strip()[:32],
            ifsc=ifsc.strip().upper()[:16],
            opening_balance_inr=ob,
            current_balance_inr=ob,
            gl_account_id=gl_acct.id,
        )
        db.session.add(ba)
    return ba


def add_bank_statement_line(
    *,
    ctx: WorkspaceAuthorizationContext,
    bank_account: BankCashAccount,
    txn_date: date,
    description: str,
    reference_no: str = "",
    debit_inr: Decimal = Decimal("0.00"),
    credit_inr: Decimal = Decimal("0.00"),
) -> BankStatementLine:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    if str(bank_account.company_id) != ctx.company_id or not description.strip():
        raise AccountingServiceError("Valid bank account and description required.")
    dr = _r2(max(Decimal("0.00"), debit_inr))
    cr = _r2(max(Decimal("0.00"), credit_inr))
    if dr == 0 and cr == 0:
        raise AccountingServiceError("Enter either debit or credit amount.")
    with portable_atomic():
        line = BankStatementLine(
            company_id=bank_account.company_id,
            bank_account_id=bank_account.id,
            txn_date=txn_date,
            description=description.strip()[:240],
            reference_no=reference_no.strip()[:80],
            debit_inr=dr,
            credit_inr=cr,
        )
        db.session.add(line)
    return line


def reconcile_bank_statement_line(
    *,
    ctx: WorkspaceAuthorizationContext,
    line: BankStatementLine,
    journal_entry_id: uuid.UUID | None = None,
    actor: User | None = None,
) -> BankStatementLine:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    cid = uuid.UUID(ctx.company_id)
    if line.company_id != cid:
        raise AccountingServiceError("Statement line not found.")
    if journal_entry_id:
        je = db.session.query(JournalEntry).filter_by(id=journal_entry_id, company_id=cid).first()
        if not je:
            raise AccountingServiceError("Matched journal entry not found.")
    with portable_atomic():
        line.reconciled = True
        line.matched_journal_id = journal_entry_id
        line.reconciled_by_id = actor.id if actor else None
        line.reconciled_at = datetime.now(timezone.utc)
    return line


def unreconcile_bank_statement_line(
    *,
    ctx: WorkspaceAuthorizationContext,
    line: BankStatementLine,
) -> BankStatementLine:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    if str(line.company_id) != ctx.company_id:
        raise AccountingServiceError("Statement line not found.")
    with portable_atomic():
        line.reconciled = False
        line.matched_journal_id = None
        line.reconciled_by_id = None
        line.reconciled_at = None
    return line


def import_bank_statement_csv(
    *,
    ctx: WorkspaceAuthorizationContext,
    bank_account: BankCashAccount,
    csv_text: str,
) -> int:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    cid = uuid.UUID(ctx.company_id)
    if bank_account.company_id != cid:
        raise AccountingServiceError("Bank account not found.")
    batch_id = uuid.uuid4().hex[:16]
    reader = csv.DictReader(io.StringIO(csv_text.strip()))
    added = 0
    with portable_atomic():
        for raw in reader:
            norm = {str(k or "").strip().lower(): str(v or "").strip() for k, v in raw.items()}
            desc = norm.get("description") or norm.get("narration") or norm.get("particulars") or ""
            dt_s = norm.get("date") or norm.get("txn_date") or norm.get("value_date") or ""
            if not desc or not dt_s:
                continue
            try:
                txn_dt = date.fromisoformat(dt_s[:10])
            except ValueError:
                continue
            dr = _r2(max(Decimal("0.00"), Decimal(norm.get("debit") or norm.get("withdrawal") or "0")))
            cr = _r2(max(Decimal("0.00"), Decimal(norm.get("credit") or norm.get("deposit") or "0")))
            if dr == 0 and cr == 0:
                continue
            db.session.add(
                BankStatementLine(
                    company_id=cid,
                    bank_account_id=bank_account.id,
                    txn_date=txn_dt,
                    description=desc[:240],
                    reference_no=(norm.get("reference") or norm.get("ref") or norm.get("utr") or "")[:80],
                    debit_inr=dr,
                    credit_inr=cr,
                    import_batch_id=batch_id,
                )
            )
            added += 1
        if not added:
            raise AccountingServiceError("No valid statement rows found in CSV (need Date, Description, Debit/Credit).")
    return added


EXPENSE_CATEGORY_GL_MAP = {
    "site_installation": "5200",
    "subcontractor": "5200",
    "freight_logistics": "5300",
}
TDS_RATE_MAP: dict[str, Decimal] = {code: Decimal(pct) for code, _label, pct in INVOICE_TDS_SECTIONS}


def record_expense(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    expense_date: date | None,
    category: str,
    vendor_name: str,
    amount_inr: Decimal,
    gst_amount_inr: Decimal = Decimal("0.00"),
    project: Project | None = None,
    bank_account: BankCashAccount | None = None,
    supplier_id: uuid.UUID | None = None,
    vendor_gstin: str = "",
    hsn_sac_code: str = "",
    tds_section: str = "none",
    receipt_url: str = "",
    payment_mode: str = "bank_transfer",
    reference_no: str = "",
    notes: str = "",
) -> Expense:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    if category not in dict(EXPENSE_CATEGORIES):
        category = "other"
    amt = _r2(amount_inr)
    gst = _r2(max(Decimal("0.00"), gst_amount_inr))
    if amt <= 0:
        raise AccountingServiceError("Expense amount must be positive.")
    total = _r2(amt + gst)
    tds_key = tds_section if tds_section in TDS_RATE_MAP else "none"
    tds_amt = _r2(amt * TDS_RATE_MAP[tds_key] / Decimal("100"))
    net_payout = max(Decimal("0.00"), _r2(total - tds_amt))
    cid = uuid.UUID(ctx.company_id)

    sup = db.session.query(Supplier).filter_by(id=supplier_id, company_id=cid).first() if supplier_id else None
    eff_vendor = (vendor_name or (sup.name if sup else "")).strip()[:160]
    eff_gstin = (vendor_gstin or (sup.gstin if sup else "")).strip().upper()[:15]

    with portable_atomic():
        exp_num = _next_accounting_number(cid, "expense")
        gl_exp_code = EXPENSE_CATEGORY_GL_MAP.get(category, "5500")
        pay_code = "1000" if (payment_mode == "cash" or (bank_account and bank_account.account_kind == "cash")) else "1010"

        j_lines: list[dict[str, Any]] = [
            {
                "account_code": gl_exp_code,
                "debit_inr": amt,
                "project_id": project.id if project else None,
                "supplier_id": sup.id if sup else None,
                "description": f"{exp_num} {category}",
            },
        ]
        if gst > 0:
            j_lines.append(
                {
                    "account_code": "1300",
                    "debit_inr": gst,
                    "project_id": project.id if project else None,
                    "supplier_id": sup.id if sup else None,
                    "description": f"{exp_num} GST ITC",
                }
            )
        if tds_amt > 0:
            j_lines.append(
                {
                    "account_code": "2150",
                    "credit_inr": tds_amt,
                    "project_id": project.id if project else None,
                    "supplier_id": sup.id if sup else None,
                    "description": f"{exp_num} TDS {tds_key}",
                }
            )
        if net_payout > 0:
            j_lines.append(
                {
                    "account_code": pay_code,
                    "credit_inr": net_payout,
                    "project_id": project.id if project else None,
                    "supplier_id": sup.id if sup else None,
                    "description": f"{exp_num} payout",
                }
            )

        journal = post_journal_in_tx(
            cid=cid,
            actor_user_id=actor.id,
            entry_date=expense_date,
            reference_type="expense",
            reference_id=None,
            narration=f"Expense {exp_num}: {eff_vendor or category}",
            lines=j_lines,
        )
        if bank_account and bank_account.company_id == cid and net_payout > 0:
            locked_ba = db.session.execute(lock_select(db.select(BankCashAccount).filter_by(id=bank_account.id))).scalar_one()
            locked_ba.current_balance_inr = _r2(Decimal(str(locked_ba.current_balance_inr)) - net_payout)

        exp = Expense(
            company_id=cid,
            expense_number=exp_num,
            expense_date=expense_date or datetime.now(timezone.utc).date(),
            category=category,
            supplier_id=sup.id if sup else None,
            vendor_name=eff_vendor,
            vendor_gstin=eff_gstin,
            hsn_sac_code=hsn_sac_code.strip()[:16],
            project_id=project.id if project and project.company_id == cid else None,
            bank_account_id=bank_account.id if bank_account and bank_account.company_id == cid else None,
            amount_inr=amt,
            gst_amount_inr=gst,
            tds_section=tds_key,
            tds_amount_inr=tds_amt,
            total_inr=total,
            payment_mode=(payment_mode if payment_mode in dict(PAYMENT_MODES) else "bank_transfer")[:24],
            reference_no=reference_no.strip()[:80],
            receipt_url=receipt_url.strip()[:500],
            status="posted",
            notes=notes.strip()[:500],
            journal_entry_id=journal.id,
            created_by_id=actor.id,
        )
        db.session.add(exp)
        db.session.flush()
        journal.reference_id = exp.id
    emit_workspace_event(ctx.company_id, "finance_updated", f"Expense {exp.expense_number}", f"₹{exp.total_inr}")
    return exp


def void_expense(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    expense: Expense,
    reason: str = "",
) -> Expense:
    require_active_workspace_permission(ctx, "finance:manage_accounting")
    cid = uuid.UUID(ctx.company_id)
    if expense.company_id != cid:
        raise AccountingServiceError("Expense not found.")
    with portable_atomic():
        locked = db.session.execute(lock_select(db.select(Expense).filter_by(id=expense.id, company_id=cid))).scalar_one()
        if locked.status == "void":
            raise AccountingServiceError("Expense is already void.")
        if locked.journal_entry_id:
            je = db.session.query(JournalEntry).filter_by(id=locked.journal_entry_id, company_id=cid).first()
            if je:
                reverse_journal_in_tx(cid=cid, actor_user_id=actor.id, original_entry=je, reason=reason or f"Void {locked.expense_number}")
        net_payout = max(Decimal("0.00"), _r2(Decimal(str(locked.total_inr or 0)) - Decimal(str(locked.tds_amount_inr or 0))))
        if locked.bank_account_id and net_payout > 0:
            locked_ba = db.session.execute(lock_select(db.select(BankCashAccount).filter_by(id=locked.bank_account_id, company_id=cid))).scalar_one_or_none()
            if locked_ba:
                locked_ba.current_balance_inr = _r2(Decimal(str(locked_ba.current_balance_inr)) + net_payout)
        locked.status = "void"
    emit_workspace_event(ctx.company_id, "finance_updated", f"Voided {expense.expense_number}", reason or "Reversed")
    return expense


def compute_financial_statements(
    cid: uuid.UUID,
    *,
    start_date: date | None = None,
    end_date: date | None = None,
) -> dict[str, Any]:
    ensure_default_coa_in_tx(cid)
    accounts = db.session.query(Account).filter_by(company_id=cid, is_active=True).order_by(Account.code).all()

    q = (
        db.session.query(
            JournalLine.account_id,
            func.coalesce(func.sum(JournalLine.debit_inr), 0),
            func.coalesce(func.sum(JournalLine.credit_inr), 0),
        )
        .join(JournalEntry, JournalEntry.id == JournalLine.entry_id)
        .filter(JournalLine.company_id == cid, JournalEntry.status.in_(("posted", "reversed")))
    )
    if start_date:
        q = q.filter(JournalEntry.entry_date >= start_date)
    if end_date:
        q = q.filter(JournalEntry.entry_date <= end_date)
    totals_map = {str(aid): (_r2(dr), _r2(cr)) for aid, dr, cr in q.group_by(JournalLine.account_id).all()}

    trial_balance: list[dict[str, Any]] = []
    income_rows: list[dict[str, Any]] = []
    expense_rows: list[dict[str, Any]] = []
    asset_rows: list[dict[str, Any]] = []
    liability_rows: list[dict[str, Any]] = []
    equity_rows: list[dict[str, Any]] = []

    total_income = Decimal("0.00")
    cogs_total = Decimal("0.00")
    total_expenses = Decimal("0.00")
    total_assets = Decimal("0.00")
    total_liabilities = Decimal("0.00")
    total_equity = Decimal("0.00")

    for acct in accounts:
        dr, cr = totals_map.get(str(acct.id), (Decimal("0.00"), Decimal("0.00")))
        if acct.account_type in ("asset", "expense"):
            net = _r2(dr - cr)
        else:
            net = _r2(cr - dr)
        row = {"account": acct, "debit": dr, "credit": cr, "net": net}
        trial_balance.append(row)
        if acct.account_type == "income":
            income_rows.append(row)
            total_income += net
        elif acct.account_type == "expense":
            expense_rows.append(row)
            total_expenses += net
            if acct.sub_type == "cogs" or acct.code == "5000":
                cogs_total += net
        elif acct.account_type == "asset":
            asset_rows.append(row)
            total_assets += net
        elif acct.account_type == "liability":
            liability_rows.append(row)
            total_liabilities += net
        elif acct.account_type == "equity":
            equity_rows.append(row)
            total_equity += net

    gross_profit = _r2(total_income - cogs_total)
    net_profit = _r2(total_income - total_expenses)

    # Cash & Bank balances from BankCashAccount + operational fallback
    bank_accounts = db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True).all()
    cash_bank_total = _r2(sum((Decimal(str(b.current_balance_inr or 0)) for b in bank_accounts), Decimal("0.00")))

    return {
        "trial_balance": trial_balance,
        "income_rows": income_rows,
        "expense_rows": expense_rows,
        "asset_rows": asset_rows,
        "liability_rows": liability_rows,
        "equity_rows": equity_rows,
        "total_income_inr": _r2(total_income),
        "cogs_inr": _r2(cogs_total),
        "gross_profit_inr": gross_profit,
        "total_expenses_inr": _r2(total_expenses),
        "net_profit_inr": net_profit,
        "total_assets_inr": _r2(total_assets),
        "total_liabilities_inr": _r2(total_liabilities),
        "total_equity_inr": _r2(total_equity + net_profit),
        "cash_bank_total_inr": cash_bank_total,
    }


def build_gstr1_summary(cid: uuid.UUID, *, start_date: date | None = None, end_date: date | None = None) -> dict[str, Any]:
    q = db.session.query(Invoice).filter(
        Invoice.company_id == cid,
        Invoice.is_deleted.is_(False),
        Invoice.status.in_(("issued", "partially_paid", "paid", "overdue")),
        Invoice.doc_type.in_(["invoice", "credit_note"]),
    )
    if start_date:
        q = q.filter(Invoice.issue_date >= start_date)
    if end_date:
        q = q.filter(Invoice.issue_date <= end_date)
    invoices = q.order_by(Invoice.issue_date.asc()).all()

    b2b: list[dict[str, Any]] = []
    b2c: list[dict[str, Any]] = []
    cdnr: list[dict[str, Any]] = []
    hsn_map: dict[str, dict[str, Any]] = {}

    for inv in invoices:
        snap = inv.client_snapshot or {}
        gstin = str(inv.customer_gstin or snap.get("gstin") or (inv.customer.gstin if inv.customer else "") or "").strip().upper()
        taxable_inv = _r2(Decimal(str(inv.subtotal_inr or 0)) - Decimal(str(inv.discount_amount_inr or 0)))
        rec = {
            "invoice_number": inv.invoice_number,
            "issue_date": inv.issue_date.isoformat(),
            "customer_name": snap.get("name") or (inv.customer.customer_name if inv.customer else "Walk-in"),
            "gstin": gstin,
            "place_of_supply": inv.place_of_supply,
            "taxable_value_inr": str(taxable_inv),
            "cgst_inr": str(_r2(inv.cgst_inr)),
            "sgst_inr": str(_r2(inv.sgst_inr)),
            "igst_inr": str(_r2(inv.igst_inr)),
            "total_amount_inr": str(_r2(inv.total_amount_inr)),
        }
        if inv.doc_type == "credit_note":
            cdnr.append(rec)
        elif gstin:
            b2b.append(rec)
        else:
            b2c.append(rec)

        sign = Decimal("-1") if inv.doc_type == "credit_note" else Decimal("1")
        line_rows = list(inv.normalized_lines or [])
        items_iter = (
            [
                {
                    "hsn_code": ln.hsn_code or "854143",
                    "uom": ln.unit_of_measure or "unit",
                    "qty": ln.qty,
                    "amount": ln.line_total_inr,
                    "gst_rate_pct": ln.gst_rate_pct,
                }
                for ln in line_rows
            ]
            if line_rows
            else list(inv.line_items or [])
        )
        inv_sub = Decimal(str(inv.subtotal_inr or 0)) or Decimal("1")
        disc_ratio = taxable_inv / inv_sub if inv_sub > 0 else Decimal("1")
        for li in items_iter:
            hsn = str(li.get("hsn") or li.get("hsn_code") or "854143").strip() or "854143"
            uom = str(li.get("uom") or li.get("unit_of_measure") or "unit").strip() or "unit"
            qty = Decimal(str(li.get("qty") or li.get("quantity") or 1))
            base_amt = _r2(li.get("amount") or li.get("total") or li.get("line_total_inr") or 0)
            line_taxable = _r2(base_amt * disc_ratio)
            eff_gst_pct = _r2(li.get("gst_rate_pct") if li.get("gst_rate_pct") is not None else (inv.gst_rate_pct or 0))
            if inv.lut_export or (inv.place_of_supply or "").startswith("96-"):
                eff_gst_pct = Decimal("0.00")
            line_tax = _r2(line_taxable * eff_gst_pct / Decimal("100"))
            if inv.tax_mode == "inter_state_igst":
                l_cgst, l_sgst, l_igst = Decimal("0.00"), Decimal("0.00"), line_tax
            else:
                l_cgst = _r2(line_tax / Decimal("2"))
                l_sgst = line_tax - l_cgst
                l_igst = Decimal("0.00")
            line_total = _r2(line_taxable + line_tax)
            bucket_key = f"{hsn}::{eff_gst_pct}"
            bucket = hsn_map.setdefault(
                bucket_key,
                {
                    "hsn": hsn,
                    "uom": uom,
                    "gst_rate_pct": eff_gst_pct,
                    "qty": Decimal("0"),
                    "taxable": Decimal("0.00"),
                    "cgst": Decimal("0.00"),
                    "sgst": Decimal("0.00"),
                    "igst": Decimal("0.00"),
                    "total_value": Decimal("0.00"),
                },
            )
            bucket["qty"] += qty * sign
            bucket["taxable"] = _r2(bucket["taxable"] + line_taxable * sign)
            bucket["cgst"] = _r2(bucket["cgst"] + l_cgst * sign)
            bucket["sgst"] = _r2(bucket["sgst"] + l_sgst * sign)
            bucket["igst"] = _r2(bucket["igst"] + l_igst * sign)
            bucket["total_value"] = _r2(bucket["total_value"] + line_total * sign)

    return {
        "b2b_count": len(b2b),
        "b2c_count": len(b2c),
        "credit_note_count": len(cdnr),
        "b2b": b2b,
        "b2c": b2c,
        "cdnr": cdnr,
        "hsn_summary": [
            {
                "hsn": v["hsn"],
                "uom": v["uom"],
                "gst_rate_pct": str(v["gst_rate_pct"]),
                "qty": str(v["qty"]),
                "taxable_value_inr": str(v["taxable"]),
                "cgst_inr": str(v["cgst"]),
                "sgst_inr": str(v["sgst"]),
                "igst_inr": str(v["igst"]),
                "total_value_inr": str(v["total_value"]),
            }
            for v in hsn_map.values()
        ],
    }


def build_gstr1_csv(cid: uuid.UUID, *, start_date: date | None = None, end_date: date | None = None) -> str:
    data = build_gstr1_summary(cid, start_date=start_date, end_date=end_date)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Bucket", "Invoice No", "Date", "Customer", "GSTIN", "Place of Supply", "Taxable INR", "CGST INR", "SGST INR", "IGST INR", "Total INR"])
    for bucket_name, rows in (("B2B", data["b2b"]), ("B2C", data["b2c"]), ("CDNR", data["cdnr"])):
        for r in rows:
            w.writerow([bucket_name, r["invoice_number"], r["issue_date"], r["customer_name"], r["gstin"], r["place_of_supply"], r["taxable_value_inr"], r["cgst_inr"], r["sgst_inr"], r["igst_inr"], r["total_amount_inr"]])
    return buf.getvalue()


TALLY_PARENT_MAP = {
    "asset": "Current Assets",
    "liability": "Current Liabilities",
    "equity": "Capital Account",
    "income": "Sales Accounts",
    "expense": "Indirect Expenses",
}


def build_tally_xml(cid: uuid.UUID, company_name: str, *, start_date: date | None = None, end_date: date | None = None) -> str:
    q = db.session.query(JournalEntry).filter(JournalEntry.company_id == cid, JournalEntry.status.in_(("posted", "reversed")))
    if start_date:
        q = q.filter(JournalEntry.entry_date >= start_date)
    if end_date:
        q = q.filter(JournalEntry.entry_date <= end_date)
    entries = q.order_by(JournalEntry.entry_date.asc()).all()
    accounts = db.session.query(Account).filter_by(company_id=cid, is_active=True).order_by(Account.code).all()

    parts = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<ENVELOPE>",
        "  <HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>",
        "  <BODY><IMPORTDATA>",
        f"    <REQUESTDESC><REPORTNAME>All Masters</REPORTNAME><STATICVARIABLES><SVCURRENTCOMPANY>{xml_escape(company_name)}</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC>",
        "    <REQUESTDATA>",
    ]
    for acct in accounts:
        parent = "Direct Expenses" if acct.sub_type in ("cogs", "direct_expense") else TALLY_PARENT_MAP.get(acct.account_type, "Sundry Creditors")
        parts.append('      <TALLYMESSAGE xmlns:UDF="TallyUDF">')
        parts.append(f'        <LEDGER NAME="{xml_escape(acct.name)}" ACTION="Create">')
        parts.append(f"          <NAME>{xml_escape(acct.name)}</NAME>")
        parts.append(f"          <PARENT>{xml_escape(parent)}</PARENT>")
        parts.append("        </LEDGER>")
        parts.append("      </TALLYMESSAGE>")

    vch_type_map = {
        "invoice": "Sales",
        "sales_return": "Credit Note",
        "payment_receipt": "Receipt",
        "supplier_bill": "Purchase",
        "supplier_payment": "Payment",
        "expense": "Payment",
        "payroll": "Payment",
    }
    for e in entries:
        dt_str = e.entry_date.strftime("%Y%m%d")
        vch_type = vch_type_map.get(e.reference_type, "Journal")
        parts.append('      <TALLYMESSAGE xmlns:UDF="TallyUDF">')
        parts.append(f'        <VOUCHER VCHTYPE="{xml_escape(vch_type)}" ACTION="Create">')
        parts.append(f"          <DATE>{dt_str}</DATE>")
        parts.append(f"          <VOUCHERTYPENAME>{xml_escape(vch_type)}</VOUCHERTYPENAME>")
        parts.append(f"          <VOUCHERNUMBER>{xml_escape(e.entry_number)}</VOUCHERNUMBER>")
        parts.append(f"          <NARRATION>{xml_escape(e.narration)}</NARRATION>")
        for ln in e.lines:
            ledger_name = ln.account.name if ln.account else "General Ledger"
            is_deemed_pos = "Yes" if ln.debit_inr > 0 else "No"
            amt = f"-{ln.debit_inr:.2f}" if ln.debit_inr > 0 else f"{ln.credit_inr:.2f}"
            parts.append("          <ALLLEDGERENTRIES.LIST>")
            parts.append(f"            <LEDGERNAME>{xml_escape(ledger_name)}</LEDGERNAME>")
            parts.append(f"            <ISDEEMEDPOSITIVE>{is_deemed_pos}</ISDEEMEDPOSITIVE>")
            parts.append(f"            <AMOUNT>{amt}</AMOUNT>")
            parts.append("          </ALLLEDGERENTRIES.LIST>")
        parts.append("        </VOUCHER>")
        parts.append("      </TALLYMESSAGE>")
    parts.extend(["    </REQUESTDATA>", "  </IMPORTDATA></BODY>", "</ENVELOPE>"])
    return "\n".join(parts)
