from django.urls import path

from . import views

urlpatterns = [
    path("leads/", views.leads_list_view, name="leads_list"),
    path("leads/new/", views.lead_create_view, name="lead_create"),
    path("leads/<uuid:lead_id>/", views.lead_detail_view, name="lead_detail"),
    path("surveys/", views.surveys_workspace_view, name="surveys_workspace"),
]
