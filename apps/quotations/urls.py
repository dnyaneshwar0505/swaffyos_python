from django.urls import path

from . import views

urlpatterns = [
    path("settings/quotations/", views.quotation_settings_view, name="quotation_settings"),
    path("quotations/", views.quotations_list_view, name="quotations_list"),
    path("quotations/new/", views.quotation_create_view, name="quotation_create"),
    path("quotations/<uuid:quotation_id>/", views.quotation_detail_view, name="quotation_detail"),
    path("api/quotations/<uuid:quotation_id>/pdf/", views.quotation_pdf_download_view, name="quotation_pdf"),
    path("proposal/<str:token>/", views.public_proposal_view, name="public_proposal"),
    path("api/public/proposals/<str:token>/pdf/", views.public_proposal_pdf_view, name="public_proposal_pdf"),
    path("api/public/proposals/<str:token>/respond/", views.public_proposal_respond_api, name="public_proposal_respond"),
]
