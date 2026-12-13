import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { isPublicSupabaseConfigured } from "@/lib/env/public";
import {
  DEFAULT_AUTHENTICATED_PATH,
  sanitizeRedirectPath,
} from "@/lib/auth/redirect";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export async function GET(request: Request) {
  const requestUrl = new URL(request.url);
  const code = requestUrl.searchParams.get("code");
  const tokenHash = requestUrl.searchParams.get("token_hash");
  const type = requestUrl.searchParams.get("type");
  const errorDescription = requestUrl.searchParams.get("error_description");
  const nextPath = sanitizeRedirectPath(
    requestUrl.searchParams.get("next"),
    DEFAULT_AUTHENTICATED_PATH
  );

  if (errorDescription) {
    return NextResponse.redirect(
      new URL("/login?error=auth_callback_error", requestUrl.origin)
    );
  }

  if (!isPublicSupabaseConfigured()) {
    return NextResponse.redirect(
      new URL("/login?error=auth_unconfigured", requestUrl.origin)
    );
  }

  const supabase = await createSupabaseServerClient();

  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      return NextResponse.redirect(new URL(nextPath, requestUrl.origin));
    }
  } else if (tokenHash && type) {
    const { error } = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: type as EmailOtpType,
    });
    if (!error) {
      return NextResponse.redirect(new URL(nextPath, requestUrl.origin));
    }
  }

  return NextResponse.redirect(
    new URL("/login?error=verification_failed", requestUrl.origin)
  );
}
