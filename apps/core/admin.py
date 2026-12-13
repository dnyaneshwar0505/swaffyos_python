from django.contrib import admin

from .models import Company, CompanyMembership, CompanySettings, Profile, User

admin.site.register(User)
admin.site.register(Profile)
admin.site.register(Company)
admin.site.register(CompanyMembership)
admin.site.register(CompanySettings)
