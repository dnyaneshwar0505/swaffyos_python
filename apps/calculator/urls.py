from django.urls import path

from . import views

urlpatterns = [
    path("calculator/", views.calculator_workspace_view, name="calculator_workspace"),
    path("api/calculator/preview/", views.calculator_preview_api, name="calculator_preview_api"),
    path("settings/calculator/", views.calculator_settings_view, name="calculator_settings"),
]
