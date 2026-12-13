from django.urls import path

from . import views

urlpatterns = [
    path("products/", views.products_list_view, name="products_list"),
    path("products/new/", views.product_create_view, name="product_create"),
    path("products/<uuid:product_id>/", views.product_detail_view, name="product_detail"),
    path("suppliers/", views.suppliers_list_view, name="suppliers_list"),
    path("suppliers/new/", views.supplier_create_view, name="supplier_create"),
]
