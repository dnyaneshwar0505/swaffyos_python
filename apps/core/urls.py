from django.urls import path

from . import views

urlpatterns = [
    path("", views.home_view, name="home"),
    path("login/", views.login_view, name="login"),
    path("signup/", views.signup_view, name="signup"),
    path("logout/", views.logout_view, name="logout"),
    path("onboarding/", views.onboarding_view, name="onboarding"),
    path("workspace/", views.workspace_dashboard_view, name="workspace"),
    path("workspace/switch/", views.switch_workspace_view, name="switch_workspace"),
    path("workspace/team/", views.team_management_view, name="team_management"),
]
