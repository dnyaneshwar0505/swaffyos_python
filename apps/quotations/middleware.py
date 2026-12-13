"""Security headers middleware for public proposal routes."""
from __future__ import annotations

from django.utils.deprecation import MiddlewareMixin


class PublicProposalSecurityHeadersMiddleware(MiddlewareMixin):
    def process_response(self, request, response):
        path = request.path or ""
        if path.startswith("/proposal/") or path.startswith("/api/public/proposals/"):
            response["Referrer-Policy"] = "no-referrer"
            response["X-Robots-Tag"] = "noindex, nofollow"
            response["X-Content-Type-Options"] = "nosniff"
            response["Cache-Control"] = "private, no-store, max-age=0"
        return response
