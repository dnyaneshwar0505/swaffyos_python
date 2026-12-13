"""Flask-SocketIO workspace rooms and real-time event broadcasting."""
from __future__ import annotations

import uuid

from flask import request
from flask_jwt_extended import decode_token
from flask_socketio import join_room

from .extensions import db, socketio
from .models import CompanyMembership


@socketio.on("connect")
def handle_socket_connect(auth=None):
    token = None
    if isinstance(auth, dict):
        token = auth.get("token")
    if not token:
        token = request.cookies.get("access_token_cookie")
    if not token:
        return False

    try:
        decoded = decode_token(token)
        uid = uuid.UUID(str(decoded["sub"]))
    except Exception:
        return False

    req_cid = request.cookies.get("active_company_id") or decoded.get("company_id")
    query = db.session.query(CompanyMembership).filter_by(user_id=uid, status="active")
    if req_cid:
        try:
            membership = query.filter_by(company_id=uuid.UUID(str(req_cid))).first()
        except ValueError:
            membership = query.first()
    else:
        membership = query.first()

    if not membership:
        return False

    join_room(f"company:{membership.company_id}")
    return True


def emit_workspace_event(company_id: str, event_type: str, title: str, detail: str = "") -> None:
    """Broadcast a real-time update to all active clients in the company room."""
    try:
        socketio.emit(
            "workspace_event",
            {"type": event_type, "title": title, "detail": detail},
            to=f"company:{company_id}",
        )
    except Exception:
        pass
