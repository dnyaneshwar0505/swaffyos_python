"""Module 15 — Permission-Aware AI Business Copilot & Forecasting Engine."""
from __future__ import annotations

import json
import os
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

import httpx
from sqlalchemy import func

from ..db_utils import portable_atomic
from ..extensions import db
from ..models import (
    BankCashAccount,
    CompanyProduct,
    CopilotConversation,
    CopilotMessage,
    EmployeeProfile,
    Expense,
    InventoryBalance,
    InventoryDamageRecoveryRequest,
    InventoryMovement,
    InventoryValuation,
    Invoice,
    Lead,
    LeaveRequest,
    Project,
    ProjectStage,
    ServiceTicket,
    Supplier,
    SupplierBill,
    User,
    Warehouse,
    WarrantyClaim,
    WarrantyRecord,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission
from .growth_svc import build_executive_reports
from .project_exec_svc import compute_project_pnl


class CopilotServiceError(Exception):
    pass


def _r2(v: Decimal | float | int | str) -> Decimal:
    return Decimal(str(v)).quantize(Decimal("0.01"))


def _fmt_inr(val: Decimal | float | int) -> str:
    return f"₹{_r2(val):,.2f}"


def _build_authorized_insights(ctx: WorkspaceAuthorizationContext, actor: User) -> dict[str, Any]:
    cid = uuid.UUID(ctx.company_id)
    today = date.today()
    data: dict[str, Any] = {"company_id": str(cid), "permissions": {}}

    # 1. Inventory & Warehouse Insights
    if ctx.has("inventory:read_balances"):
        data["permissions"]["inventory"] = True
        wh_rows = db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).all()
        wh_map = {w.id: w for w in wh_rows}
        vals = db.session.query(InventoryValuation).filter_by(company_id=cid).all()
        wh_values: dict[uuid.UUID, Decimal] = {}
        for v in vals:
            wh_values[v.warehouse_id] = wh_values.get(v.warehouse_id, Decimal("0.00")) + Decimal(str(v.total_stock_value_inr or 0))
        ranked_wh = sorted(
            [{"id": str(wid), "name": wh_map[wid].name, "code": wh_map[wid].code, "value_inr": _r2(val)} for wid, val in wh_values.items() if wid in wh_map],
            key=lambda r: r["value_inr"],
            reverse=True,
        )

        # Burn-rate reorder prediction (last 30 days outward qty)
        since_30 = datetime.now(timezone.utc) - timedelta(days=30)
        out_mvs = db.session.query(
            InventoryMovement.warehouse_id,
            InventoryMovement.company_product_id,
            func.coalesce(func.sum(func.abs(InventoryMovement.qty_delta)), 0),
        ).filter(
            InventoryMovement.company_id == cid,
            InventoryMovement.qty_delta < 0,
            InventoryMovement.created_at >= since_30,
        ).group_by(InventoryMovement.warehouse_id, InventoryMovement.company_product_id).all()
        burn_map = {(wid, pid): Decimal(str(tot)) for wid, pid, tot in out_mvs}

        balances = db.session.query(InventoryBalance).filter_by(company_id=cid).all()
        reorder_items: list[dict[str, Any]] = []
        for b in balances:
            burn_30 = burn_map.get((b.warehouse_id, b.company_product_id), Decimal("0"))
            daily_burn = burn_30 / Decimal("30")
            days_left = int(b.available_qty / daily_burn) if daily_burn > 0 else None
            is_low = (b.reorder_level > 0 and b.on_hand_qty <= b.reorder_level) or (days_left is not None and days_left <= 14)
            if is_low:
                suggested_order = max(Decimal("1"), (b.reorder_level * Decimal("2")) - b.available_qty, burn_30 - b.available_qty)
                reorder_items.append(
                    {
                        "product": b.company_product.name if b.company_product else "Product",
                        "warehouse": b.warehouse.code if b.warehouse else "-",
                        "available_qty": str(b.available_qty),
                        "reorder_level": str(b.reorder_level),
                        "burn_30d": str(burn_30),
                        "est_days_cover": days_left,
                        "suggested_qty": str(suggested_order.quantize(Decimal("1"))),
                    }
                )

        # Damage analytics by product
        dmg_reqs = db.session.query(InventoryDamageRecoveryRequest).filter_by(company_id=cid).all()
        dmg_by_prod: dict[str, dict[str, Any]] = {}
        for r in dmg_reqs:
            prod = db.session.get(CompanyProduct, r.company_product_id)
            pname = prod.name if prod else "Unknown"
            bucket = dmg_by_prod.setdefault(pname, {"product": pname, "qty": Decimal("0"), "est_loss_inr": Decimal("0.00")})
            bucket["qty"] += Decimal(str(r.qty or 0))
            bucket["est_loss_inr"] += Decimal(str(r.estimated_loss_inr or 0))

        data["inventory"] = {
            "total_valuation_inr": _r2(sum(wh_values.values(), Decimal("0.00"))) if ctx.has("inventory:read_valuation") else None,
            "ranked_warehouses": ranked_wh if ctx.has("inventory:read_valuation") else [{"name": w.name, "code": w.code} for w in wh_rows],
            "reorder_predictions": reorder_items[:10],
            "top_damaged_products": sorted(dmg_by_prod.values(), key=lambda x: x["qty"], reverse=True)[:5],
        }

    # 2. Projects & Budgets
    if ctx.has_any(("projects:read_all", "projects:read_assigned")):
        data["permissions"]["projects"] = True
        projs_q = db.session.query(Project).filter_by(company_id=cid)
        if not ctx.has("projects:read_all"):
            projs_q = projs_q.filter(Project.assigned_pm_id == actor.id)
        projs = projs_q.all()
        delayed = []
        over_budget = []
        for p in projs:
            pnl = compute_project_pnl(p)
            has_blocked = db.session.query(ProjectStage).filter(
                ProjectStage.project_id == p.id, ProjectStage.status.in_(["delayed", "blocked"])
            ).count() > 0
            if p.status == "active" and (has_blocked or (p.expected_completion_date and p.expected_completion_date < today)):
                delayed.append({"id": str(p.id), "number": p.project_number, "name": p.project_name, "due": p.expected_completion_date.isoformat() if p.expected_completion_date else "Stage blocked"})
            if pnl["over_budget"]:
                over_budget.append({"id": str(p.id), "number": p.project_number, "name": p.project_name, "budget_inr": _r2(pnl["total_budget_inr"]), "actual_cost_inr": _r2(pnl["total_cost_inr"]), "overrun_inr": _r2(pnl["total_cost_inr"] - pnl["total_budget_inr"])})
        data["projects"] = {
            "total": len(projs),
            "active": sum(1 for p in projs if p.status == "active"),
            "delayed": delayed[:8],
            "over_budget": over_budget[:8],
        }

    # 3. Finance, Receivables, Payables & Cash-Flow Forecast
    if ctx.has_any(("finance:read", "finance:manage_accounting")):
        data["permissions"]["finance"] = True
        rpt = build_executive_reports(cid)
        invs = db.session.query(Invoice).filter(
            Invoice.company_id == cid, Invoice.status != "void", Invoice.is_deleted.is_(False), Invoice.balance_due_inr > 0
        ).all()
        overdue_invs = [
            {
                "invoice_number": i.invoice_number,
                "customer": (i.client_snapshot or {}).get("name") or (i.customer.customer_name if i.customer else "Client"),
                "due_date": i.due_date.isoformat() if i.due_date else "",
                "balance_due_inr": _r2(i.balance_due_inr),
            }
            for i in invs
            if i.due_date and i.due_date < today
        ]
        bills = db.session.query(SupplierBill).filter(
            SupplierBill.company_id == cid, SupplierBill.status.in_(["unpaid", "partially_paid", "overdue"]), SupplierBill.balance_due_inr > 0
        ).all()
        payables_by_sup: dict[str, Decimal] = {}
        for b in bills:
            sname = b.supplier.name if b.supplier else "Supplier"
            payables_by_sup[sname] = payables_by_sup.get(sname, Decimal("0.00")) + Decimal(str(b.balance_due_inr or 0))

        # 30-day Cash-Flow Forecast
        horizon_30 = today + timedelta(days=30)
        inflow_30 = sum((Decimal(str(i.balance_due_inr or 0)) for i in invs if not i.due_date or i.due_date <= horizon_30), Decimal("0.00"))
        outflow_bills_30 = sum((Decimal(str(b.balance_due_inr or 0)) for b in bills if not b.due_date or b.due_date <= horizon_30), Decimal("0.00"))
        monthly_payroll = sum(
            (Decimal(str(e.base_salary_inr or 0)) + Decimal(str(e.hra_inr or 0)) + Decimal(str(e.allowances_inr or 0)) - Decimal(str(e.pf_deduction_inr or 0)))
            for e in db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active").all()
        )
        cash_now = rpt["finance"]["cash_bank_inr"]
        projected_30 = _r2(cash_now + inflow_30 - outflow_bills_30 - monthly_payroll)

        data["finance"] = {
            "invoiced_total_inr": rpt["finance"]["invoiced_total_inr"],
            "collected_total_inr": rpt["finance"]["collected_total_inr"],
            "receivables_inr": rpt["finance"]["receivables_inr"],
            "purchases_total_inr": rpt["finance"]["purchases_total_inr"],
            "payables_inr": rpt["finance"]["payables_inr"],
            "expenses_total_inr": rpt["finance"]["expenses_total_inr"],
            "gross_profit_inr": rpt["finance"]["gross_profit_inr"],
            "net_profit_inr": rpt["finance"]["net_profit_inr"],
            "cash_bank_inr": cash_now,
            "overdue_invoices": sorted(overdue_invs, key=lambda r: r["balance_due_inr"], reverse=True)[:10],
            "top_supplier_payables": [{"supplier": k, "due_inr": _r2(v)} for k, v in sorted(payables_by_sup.items(), key=lambda kv: kv[1], reverse=True)[:8]],
            "forecast_30d": {
                "current_cash_inr": _r2(cash_now),
                "expected_inflows_inr": _r2(inflow_30),
                "due_supplier_payables_inr": _r2(outflow_bills_30),
                "est_monthly_payroll_inr": _r2(monthly_payroll),
                "projected_closing_cash_inr": projected_30,
            },
        }

    if ctx.has("hr:read"):
        data["permissions"]["hr"] = True
        active_emps = db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active").all()
        pending_leaves = db.session.query(LeaveRequest).filter_by(company_id=cid, status="pending").count()
        est_payroll = sum(
            max(Decimal("0.00"), _r2(Decimal(str(e.base_salary_inr)) + Decimal(str(e.hra_inr)) + Decimal(str(e.allowances_inr)) - Decimal(str(e.pf_deduction_inr))))
            for e in active_emps
        )
        data["hr"] = {
            "active_employees": len(active_emps),
            "pending_leaves": pending_leaves,
            "est_monthly_payroll_inr": _r2(est_payroll),
        }

    if ctx.has("service:read"):
        data["permissions"]["service"] = True
        open_tickets = db.session.query(ServiceTicket).filter(
            ServiceTicket.company_id == cid, ServiceTicket.status.in_(("open", "in_progress"))
        ).count()
        active_warranties = db.session.query(WarrantyRecord).filter(
            WarrantyRecord.company_id == cid, WarrantyRecord.status == "active", WarrantyRecord.expires_on >= today
        ).count()
        pending_claims = db.session.query(WarrantyClaim).filter(
            WarrantyClaim.company_id == cid, WarrantyClaim.status.in_(("submitted", "approved"))
        ).count()
        data["service"] = {
            "open_tickets": open_tickets,
            "active_warranties": active_warranties,
            "pending_claims": pending_claims,
        }

    return data


def _answer_deterministically(question: str, insights: dict[str, Any]) -> tuple[str, list[dict[str, str]]]:
    q = question.lower().strip()
    perms = insights.get("permissions", {})
    citations: list[dict[str, str]] = []

    if any(k in q for k in ("warehouse", "stock value", "inventory value", "highest value")):
        if not perms.get("inventory"):
            return ("You do not have `inventory:read_balances` permission to view warehouse inventory data.", [])
        inv = insights["inventory"]
        ranked = inv["ranked_warehouses"]
        citations.append({"label": "Inventory Overview", "href": "/inventory"})
        if inv["total_valuation_inr"] is None:
            return (
                "Your role allows viewing warehouse lists, but `inventory:read_valuation` is required for INR stock valuations. "
                f"Active warehouses: {', '.join(w['name'] for w in ranked) or 'None'}.",
                citations,
            )
        if not ranked:
            return ("No warehouse valuation records exist yet. Record opening stock or a GRN to populate valuations.", citations)
        top = ranked[0]
        lines = [f"**{top['name']} ({top['code']})** currently holds the highest inventory value at **{_fmt_inr(top['value_inr'])}** (out of **{_fmt_inr(inv['total_valuation_inr'])}** total across all warehouses)."]
        for w in ranked[:5]:
            lines.append(f"- {w['code']} — {w['name']}: {_fmt_inr(w['value_inr'])}")
        return ("\n".join(lines), citations)

    if any(k in q for k in ("reorder", "low stock", "out of stock", "buy", "purchase recommendation")):
        if not perms.get("inventory"):
            return ("Missing `inventory:read_balances` permission to inspect stock reorder predictions.", [])
        items = insights["inventory"]["reorder_predictions"]
        citations.extend([{"label": "Inventory Balances", "href": "/inventory"}, {"label": "Procurement (PO/PR)", "href": "/procurement"}])
        if not items:
            return ("All tracked products are currently above their reorder levels and 14-day burn-rate thresholds.", citations)
        lines = [f"Found **{len(items)} SKU(s)** requiring reorder attention based on reorder levels & 30-day outward burn rate:"]
        for it in items:
            cover = f"{it['est_days_cover']} days cover" if it["est_days_cover"] is not None else "Below min level"
            lines.append(f"- **{it['product']}** @ `{it['warehouse']}`: Available `{it['available_qty']}` (Min `{it['reorder_level']}`, 30d burn `{it['burn_30d']}`, {cover}) → Suggested reorder: **{it['suggested_qty']}**")
        return ("\n".join(lines), citations)

    if any(k in q for k in ("damage", "damaged", "write-off", "write off", "recovery")):
        if not perms.get("inventory"):
            return ("Missing `inventory:read_balances` permission to inspect damage analytics.", [])
        top_dmg = insights["inventory"]["top_damaged_products"]
        citations.append({"label": "Damage & Recovery Queue", "href": "/inventory/damage"})
        if not top_dmg:
            return ("No damaged inventory recovery requests have been logged yet.", citations)
        lines = ["**Top Damaged Products (by requested qty & estimated loss):**"]
        for d in top_dmg:
            lines.append(f"- **{d['product']}**: {d['qty']} units (Est. loss {_fmt_inr(d['est_loss_inr'])})")
        return ("\n".join(lines), citations)

    if any(k in q for k in ("budget", "overrun", "delayed", "project")):
        if not perms.get("projects"):
            return ("Missing `projects:read_all` / `projects:read_assigned` permission to inspect projects.", [])
        pr = insights["projects"]
        citations.append({"label": "Projects", "href": "/projects"})
        lines = [f"Active Projects: **{pr['active']}** (Total: {pr['total']})."]
        if pr["over_budget"]:
            lines.append("\n**Projects Exceeding Budget:**")
            for p in pr["over_budget"]:
                lines.append(f"- **{p['number']} — {p['name']}**: Cost {_fmt_inr(p['actual_cost_inr'])} vs Budget {_fmt_inr(p['budget_inr'])} (Overrun: {_fmt_inr(p['overrun_inr'])})")
                citations.append({"label": p["number"], "href": f"/projects/{p['id']}"})
        else:
            lines.append("- No active projects are currently exceeding configured budgets.")
        if pr["delayed"]:
            lines.append("\n**Delayed / Blocked Projects:**")
            for p in pr["delayed"]:
                lines.append(f"- **{p['number']} — {p['name']}** (Due/Reason: {p['due']})")
        return ("\n".join(lines), citations)

    if any(k in q for k in ("overdue", "receivable", "outstanding", "customer payment", "who owes")):
        if not perms.get("finance"):
            return ("You do not have `finance:read` permission to view customer receivables or overdue invoices.", [])
        fin = insights["finance"]
        citations.append({"label": "Invoice & Billing Studio", "href": "/finance/invoices"})
        ov = fin["overdue_invoices"]
        lines = [f"Total Customer Receivables: **{_fmt_inr(fin['receivables_inr'])}** ({len(ov)} overdue invoice(s))."]
        for inv in ov:
            lines.append(f"- **{inv['invoice_number']}** ({inv['customer']}): **{_fmt_inr(inv['balance_due_inr'])}** due since `{inv['due_date']}`")
        return ("\n".join(lines), citations)

    if any(k in q for k in ("supplier", "payable", "owe supplier", "vendor")):
        if not perms.get("finance"):
            return ("You do not have `finance:read` permission to view supplier payables.", [])
        fin = insights["finance"]
        citations.append({"label": "Procurement & Supplier Aging", "href": "/procurement"})
        sups = fin["top_supplier_payables"]
        lines = [f"Total Supplier Payables: **{_fmt_inr(fin['payables_inr'])}**."]
        for s in sups:
            lines.append(f"- **{s['supplier']}**: {_fmt_inr(s['due_inr'])}")
        return ("\n".join(lines), citations)

    if any(k in q for k in ("cash flow", "cashflow", "forecast", "30 day", "projection")):
        if not perms.get("finance"):
            return ("You do not have `finance:read` permission to view cash-flow forecasts.", [])
        fc = insights["finance"]["forecast_30d"]
        citations.extend([{"label": "Accounting & GL", "href": "/finance/accounting"}, {"label": "Reports", "href": "/reports"}])
        return (
            "**30-Day Cash-Flow Forecast (Live Company Data):**\n"
            f"- Current Cash & Bank Balance: **{_fmt_inr(fc['current_cash_inr'])}**\n"
            f"- Expected Customer Inflows (Receivables due <=30d): **+{_fmt_inr(fc['expected_inflows_inr'])}**\n"
            f"- Supplier Payables Due (<=30d): **-{_fmt_inr(fc['due_supplier_payables_inr'])}**\n"
            f"- Est. Monthly Payroll Commitment: **-{_fmt_inr(fc['est_monthly_payroll_inr'])}**\n"
            f"- **Projected 30-Day Closing Cash:** **{_fmt_inr(fc['projected_closing_cash_inr'])}**",
            citations,
        )

    if any(k in q for k in ("payroll", "salary", "employee", "hr", "staff")):
        if not perms.get("hr") and not perms.get("finance"):
            return ("Missing `hr:read` permission to inspect HR & payroll data.", [])
        citations.append({"label": "HR & Payroll", "href": "/hr"})
        lines = ["**HR & Payroll Summary:**"]
        if perms.get("hr"):
            hr = insights["hr"]
            lines.append(f"- Active Employees: **{hr['active_employees']}** | Pending Leaves: **{hr['pending_leaves']}**")
            lines.append(f"- Est. Monthly Net Payroll: **{_fmt_inr(hr['est_monthly_payroll_inr'])}**")
        elif perms.get("finance"):
            fc = insights["finance"]["forecast_30d"]
            lines.append(f"- Monthly Net Payroll Estimate: **{_fmt_inr(fc['est_monthly_payroll_inr'])}**")
        return ("\n".join(lines), citations)

    if any(k in q for k in ("ticket", "service", "warranty", "amc")):
        if not perms.get("service"):
            return ("Missing `service:read` permission to inspect after-sales service data.", [])
        sv = insights["service"]
        citations.append({"label": "After-Sales Service", "href": "/service"})
        return (
            "**After-Sales Service Summary:**\n"
            f"- Open Service Tickets: **{sv['open_tickets']}**\n"
            f"- Active Warranties: **{sv['active_warranties']}** | Pending Warranty Claims: **{sv['pending_claims']}**",
            citations,
        )

    # Default Executive Health Summary
    summary_parts = ["**Live Authorized Swaffy Solar OS Summary:**"]
    if perms.get("finance"):
        f = insights["finance"]
        summary_parts.append(
            f"- **Finance**: Revenue {_fmt_inr(f['invoiced_total_inr'])} | Purchases {_fmt_inr(f['purchases_total_inr'])} | Expenses {_fmt_inr(f['expenses_total_inr'])} | Net Profit **{_fmt_inr(f['net_profit_inr'])}** | Cash & Bank {_fmt_inr(f['cash_bank_inr'])}"
        )
        summary_parts.append(f"- **Receivables / Payables**: Customers owe {_fmt_inr(f['receivables_inr'])} | We owe suppliers {_fmt_inr(f['payables_inr'])}")
        citations.append({"label": "Executive Reports", "href": "/reports"})
    if perms.get("inventory"):
        inv = insights["inventory"]
        val_txt = _fmt_inr(inv["total_valuation_inr"]) if inv["total_valuation_inr"] is not None else "Restricted"
        summary_parts.append(f"- **Inventory**: Total Valuation {val_txt} | Low-stock / Reorder Alerts: **{len(inv['reorder_predictions'])}**")
        citations.append({"label": "Inventory", "href": "/inventory"})
    if perms.get("projects"):
        pr = insights["projects"]
        summary_parts.append(f"- **Projects**: {pr['active']} active ({len(pr['delayed'])} delayed, {len(pr['over_budget'])} over budget)")
        citations.append({"label": "Projects", "href": "/projects"})
    if perms.get("hr"):
        hr = insights["hr"]
        summary_parts.append(f"- **HR**: {hr['active_employees']} active employees | {hr['pending_leaves']} pending leaves")
    if perms.get("service"):
        sv = insights["service"]
        summary_parts.append(f"- **Service**: {sv['open_tickets']} open tickets | {sv['pending_claims']} warranty claims")

    summary_parts.append("\nTry asking: *\"Which warehouse has the highest stock value?\"*, *\"Which products should we reorder?\"*, *\"Which projects are over budget?\"*, *\"Which invoices are overdue?\"*, or *\"30-day cash flow forecast\"*.")
    return ("\n".join(summary_parts), citations)


def _optional_llm_polish(question: str, insights: dict[str, Any], fallback_text: str) -> str:
    api_key = (os.environ.get("SWAFFY_AI_API_KEY") or "").strip()
    endpoint = (os.environ.get("SWAFFY_AI_ENDPOINT") or "").strip()
    model = (os.environ.get("SWAFFY_AI_MODEL") or "gpt-4o-mini").strip()
    if not api_key or not endpoint:
        return fallback_text
    try:
        resp = httpx.post(
            endpoint,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={
                "model": model,
                "messages": [
                    {
                        "role": "system",
                        "content": (
                            "You are Swaffy Solar OS Business Copilot. Answer ONLY using the exact JSON metrics provided. "
                            "Never invent numbers or extrapolate missing fields. Keep answers concise in INR."
                        ),
                    },
                    {"role": "user", "content": f"Question: {question}\n\nAuthorized Company Data:\n{json.dumps(insights, default=str)}"},
                ],
                "temperature": 0.1,
            },
            timeout=10.0,
        )
        if resp.status_code == 200:
            body = resp.json()
            txt = body.get("choices", [{}])[0].get("message", {}).get("content", "").strip()
            if txt:
                return txt
    except Exception:
        pass
    return fallback_text


def ask_copilot(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    question: str,
    conversation_id: uuid.UUID | None = None,
) -> tuple[CopilotConversation, CopilotMessage]:
    require_active_workspace_permission(ctx, "ai:use")
    clean_q = question.strip()
    if not clean_q:
        raise CopilotServiceError("Enter a question for Swaffy AI Copilot.")
    cid = uuid.UUID(ctx.company_id)

    insights = _build_authorized_insights(ctx, actor)
    answer_text, citations = _answer_deterministically(clean_q, insights)
    answer_text = _optional_llm_polish(clean_q, insights, answer_text)

    with portable_atomic():
        conv = None
        if conversation_id:
            conv = db.session.query(CopilotConversation).filter_by(id=conversation_id, company_id=cid, user_id=actor.id).first()
        if not conv:
            conv = CopilotConversation(company_id=cid, user_id=actor.id, title=clean_q[:120])
            db.session.add(conv)
            db.session.flush()
        db.session.add(CopilotMessage(company_id=cid, conversation_id=conv.id, role="user", content=clean_q))
        reply = CopilotMessage(
            company_id=cid,
            conversation_id=conv.id,
            role="assistant",
            content=answer_text,
            citations_json=citations,
        )
        db.session.add(reply)
    return conv, reply
