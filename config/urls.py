"""Root URL routing for Swaffy Solar OS."""
from django.contrib import admin
from django.urls import include, path

urlpatterns = [
    path("admin/", admin.site.urls),
    path("", include("apps.core.urls")),
    path("", include("apps.crm.urls")),
    path("", include("apps.calculator.urls")),
    path("", include("apps.catalog.urls")),
    path("", include("apps.quotations.urls")),
    path("", include("apps.projects.urls")),
    path("", include("apps.inventory.urls")),
]
