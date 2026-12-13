from django.urls import path

from . import views

urlpatterns = [
    path("projects/", views.projects_list_view, name="projects_list"),
    path("projects/convert/<uuid:quotation_id>/", views.convert_quotation_view, name="convert_quotation_to_project"),
    path("projects/<uuid:project_id>/", views.project_detail_view, name="project_detail"),
]
