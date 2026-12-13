from django.urls import path

from . import views

urlpatterns = [
    path("inventory/", views.inventory_overview_view, name="inventory_overview"),
    path("inventory/movements/", views.inventory_movements_view, name="inventory_movements"),
    path("inventory/warehouses/", views.warehouses_view, name="inventory_warehouses"),
    path("api/inventory/available-serials/", views.available_serials_api, name="api_available_serials"),
    path("api/inventory/damage/usable-serials/", views.available_serials_api, name="api_damage_usable_serials"),
    path("api/inventory/damage/damaged-serials/", views.damaged_serials_api, name="api_damaged_serials"),
    path("api/inventory/opening-stock-eligibility/", views.opening_stock_eligibility_api, name="api_opening_stock_eligibility"),
]
