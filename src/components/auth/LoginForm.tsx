"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { PasswordInput } from "@/components/ui/PasswordInput";
import { mapSupabaseAuthError } from "@/lib/auth/errors";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { getZodFieldErrors, loginSchema } from "@/schemas/auth";

interface LoginFormProps {
  nextPath: string;
  supabaseConfigured: boolean;
  initialNotice?: {
    tone: "error" | "info" | "success";
    message: string;
  } | null;
}

type LoginField = "email" | "password";

export function LoginForm({
  nextPath,
  supabaseConfigured,
  initialNotice = null,
}: LoginFormProps) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<LoginField, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  function validateSingleField(field: LoginField, nextEmail: string, nextPassword: string) {
    const parsed = loginSchema.safeParse({
      email: nextEmail,
      password: nextPassword,
    });

    if (parsed.success) {
      setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
      return;
    }

    const errors = getZodFieldErrors(parsed.error);
    setFieldErrors((prev) => ({ ...prev, [field]: errors[field] }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      setFieldErrors(getZodFieldErrors(parsed.error));
      return;
    }

    setFieldErrors({});

    if (!supabaseConfigured) {
      setFormError(
        "Supabase environment keys are missing. Configure NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY to sign in."
      );
      return;
    }

    setIsSubmitting(true);

    try {
      const supabase = createSupabaseBrowserClient();
      const { error } = await supabase.auth.signInWithPassword({
        email: parsed.data.email,
        password: parsed.data.password,
      });

      if (error) {
        setFormError(mapSupabaseAuthError(error.message));
        setIsSubmitting(false);
        return;
      }

      router.replace(nextPath);
      router.refresh();
    } catch {
      setFormError("Unable to complete sign in right now. Please try again.");
      setIsSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-4">
      {!supabaseConfigured ? (
        <Alert tone="warning" title="Authentication unavailable locally">
          Public Supabase keys are not configured in this environment.
        </Alert>
      ) : null}

      {formError ? <Alert tone="error">{formError}</Alert> : null}

      {!formError && initialNotice ? (
        <Alert tone={initialNotice.tone}>{initialNotice.message}</Alert>
      ) : null}

      <Input
        id="login-email"
        name="email"
        type="email"
        label="Work email"
        placeholder="name@company.in"
        autoComplete="email"
        inputMode="email"
        spellCheck={false}
        required
        value={email}
        disabled={isSubmitting}
        error={fieldErrors.email}
        onChange={(event) => {
          const value = event.target.value;
          setEmail(value);
          if (fieldErrors.email) {
            validateSingleField("email", value, password);
          }
        }}
        onBlur={() => validateSingleField("email", email, password)}
      />

      <PasswordInput
        id="login-password"
        name="password"
        label="Password"
        placeholder="Enter your password"
        autoComplete="current-password"
        required
        value={password}
        disabled={isSubmitting}
        error={fieldErrors.password}
        onChange={(event) => {
          const value = event.target.value;
          setPassword(value);
          if (fieldErrors.password) {
            validateSingleField("password", email, value);
          }
        }}
        onBlur={() => validateSingleField("password", email, password)}
      />

      <div className="pt-1">
        <Button
          type="submit"
          fullWidth
          size="lg"
          isLoading={isSubmitting}
          loadingText="Signing in..."
        >
          Sign in to Swaffy Solar OS
        </Button>
      </div>
    </form>
  );
}
