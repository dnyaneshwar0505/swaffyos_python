import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getPublicSupabaseEnv, isPublicSupabaseConfigured } from "@/lib/env/public";
import {
  DEFAULT_AUTHENTICATED_PATH,
  buildLoginRedirectUrl,
  isAuthRoute,
  isProtectedRoute,
  sanitizeRedirectPath,
} from "@/lib/auth/redirect";
import type { Database } from "@/types/database";

function copyCookies(from: NextResponse, to: NextResponse): void {
  for (const cookie of from.cookies.getAll()) {
    to.cookies.set(cookie);
  }
}

function applyPublicProposalSecurityHeaders(
  pathname: string,
  response: NextResponse
): void {
  if (pathname === "/proposal" || pathname.startsWith("/proposal/")) {
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
  }
}

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  if (!isPublicSupabaseConfigured()) {
    if (isProtectedRoute(pathname)) {
      const loginUrl = new URL(
        buildLoginRedirectUrl(pathname, search),
        request.url
      );
      return NextResponse.redirect(loginUrl);
    }
    const res = NextResponse.next({ request });
    applyPublicProposalSecurityHeaders(pathname, res);
    return res;
  }

  let response = NextResponse.next({ request });
  const { url, anonKey } = getPublicSupabaseEnv();

  const supabase = createServerClient<Database>(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }

        response = NextResponse.next({ request });

        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
      },
    },
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user && isProtectedRoute(pathname)) {
    const loginUrl = new URL(
      buildLoginRedirectUrl(pathname, search),
      request.url
    );
    const redirectResponse = NextResponse.redirect(loginUrl);
    copyCookies(response, redirectResponse);
    return redirectResponse;
  }

  if (user && isAuthRoute(pathname)) {
    const target = sanitizeRedirectPath(
      request.nextUrl.searchParams.get("next"),
      DEFAULT_AUTHENTICATED_PATH
    );
    const targetUrl = new URL(target, request.url);
    const redirectResponse = NextResponse.redirect(targetUrl);
    copyCookies(response, redirectResponse);
    return redirectResponse;
  }

  applyPublicProposalSecurityHeaders(pathname, response);
  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
