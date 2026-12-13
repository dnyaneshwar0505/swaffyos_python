"""Module 15 — AI Business Copilot Portal blueprint."""
from __future__ import annotations

import uuid

from flask import Blueprint, flash, g, jsonify, redirect, render_template, request

from ..extensions import db
from ..models import CopilotConversation
from ..security import AuthorizationError, permission_required
from ..services.copilot_svc import CopilotServiceError, _build_authorized_insights, ask_copilot
from ..validators import parse_uuid

copilot_bp = Blueprint("copilot", __name__)


@copilot_bp.route("/copilot", methods=["GET", "POST"])
@permission_required("ai:use")
def copilot_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    conv_id = parse_uuid(request.args.get("c") or request.form.get("conversation_id"))

    if request.method == "POST":
        try:
            conv, _reply = ask_copilot(
                ctx=ctx,
                actor=g.current_user,
                question=request.form.get("question") or "",
                conversation_id=conv_id,
            )
            return redirect(f"/copilot?c={conv.id}")
        except (AuthorizationError, CopilotServiceError) as exc:
            flash(str(exc), "danger")

    conversations = (
        db.session.query(CopilotConversation)
        .filter_by(company_id=cid, user_id=g.current_user.id)
        .order_by(CopilotConversation.updated_at.desc())
        .limit(20)
        .all()
    )
    active_conv = (
        db.session.query(CopilotConversation).filter_by(id=conv_id, company_id=cid, user_id=g.current_user.id).first()
        if conv_id
        else (conversations[0] if conversations else None)
    )
    insights = _build_authorized_insights(ctx, g.current_user)
    return render_template(
        "copilot/workspace.html",
        active_nav="copilot",
        page_title="AI Business Copilot",
        conversations=conversations,
        active_conv=active_conv,
        insights=insights,
    )


@copilot_bp.post("/api/copilot/ask")
@permission_required("ai:use")
def copilot_ask_api():
    data = request.get_json(silent=True) or {}
    try:
        conv, reply = ask_copilot(
            ctx=g.workspace_ctx,
            actor=g.current_user,
            question=str(data.get("question") or ""),
            conversation_id=parse_uuid(data.get("conversation_id")),
        )
        return jsonify(
            {
                "conversation_id": str(conv.id),
                "reply": reply.content,
                "citations": reply.citations_json,
            }
        )
    except (AuthorizationError, CopilotServiceError) as exc:
        return jsonify({"error": str(exc)}), 400
