"""Unified entry point for Swaffy Solar OS (Flask + SocketIO + Gevent).

Local development (SQLite + Gevent WebSocket server):
    python app.py

Production (Ubuntu + Gunicorn GeventWebSocketWorker + PostgreSQL):
    gunicorn app:app -c deploy/gunicorn.conf.py
"""
from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent


def _delegate_to_project_venv_if_needed() -> None:
    if __name__ != "__main__" or importlib.util.find_spec("flask") is not None:
        return
    venv_python = (
        BASE_DIR / ".venv" / ("Scripts" if os.name == "nt" else "bin") / ("python.exe" if os.name == "nt" else "python")
    )
    if venv_python.is_file() and Path(sys.executable).resolve() != venv_python.resolve():
        raise SystemExit(
            subprocess.call([str(venv_python), str(Path(__file__).resolve()), *sys.argv[1:]])
        )


_delegate_to_project_venv_if_needed()

if "pytest" not in sys.modules:
    from gevent import monkey

    monkey.patch_all()

from swaffy import create_app  # noqa: E402
from swaffy.extensions import db, socketio  # noqa: E402

env_name = "development" if __name__ == "__main__" else os.environ.get("FLASK_ENV", "production")
app = create_app(env_name)
application = app


def main() -> None:
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    use_rel = bool(app.config.get("DEBUG", False)) and os.environ.get("SWAFFY_DISABLE_RELOADER") != "1"

    if not use_rel or os.environ.get("WERKZEUG_RUN_MAIN") == "true":
        with app.app_context():
            if (BASE_DIR / "migrations").is_dir():
                from flask_migrate import upgrade

                upgrade()
            else:
                db.create_all()
            from swaffy.services.rbac_svc import ensure_bootstrap_super_admin, ensure_system_roles

            ensure_system_roles()
            ensure_bootstrap_super_admin()

        print(f"Swaffy Solar OS running at http://{host}:{port}/ (Flask + Gevent + Socket.IO)")
    socketio.run(app, host=host, port=port, debug=app.config.get("DEBUG", False), use_reloader=use_rel)


if __name__ == "__main__":
    main()
