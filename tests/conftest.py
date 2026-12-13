import pytest

from swaffy import create_app
from swaffy.extensions import db


@pytest.fixture()
def app(tmp_path):
    app = create_app("testing")
    app.config["SWAFFY_PDF_STORAGE_DIR"] = str(tmp_path / "pdfs")
    with app.app_context():
        db.create_all()
        yield app
        db.session.remove()
        db.drop_all()


@pytest.fixture()
def client(app):
    return app.test_client()
