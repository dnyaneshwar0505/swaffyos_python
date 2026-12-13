"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { PasswordInput } from "@/components/ui/PasswordInput";
import { mapSupabaseAuthError } from "@/lib/auth/errors";
import { DEFAULT_AUTHENTICATED_PATH } from "@/lib/auth/redirect";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { getZodFieldErrors, signupSchema } from "@/schemas/auth";

interface SignupFormProps {
  supabaseConfigured: boolean;
}

type SignupField = "fullName" | "email" | "password" | "confirmPassword";

export function SignupForm({ supabaseConfigured }: SignupFormProps) {
  const router = useRouter();
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<SignupField, string>>
  >({});
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmationEmail, setConfirmationEmail] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  function validateSingleField(
    field: SignupField,
    values: {
      fullName: string;
      email: string;
      password: string;
      confirmPassword: string;
    }
  ) {
    const parsed = signupSchema.safeParse(values);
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

    const parsed = signupSchema.safeParse({
      fullName,
      email,
      password,
      confirmPassword,
    });

    if (!parsed.success) {
      setFieldErrors(getZodFieldErrors(parsed.error));
      return;
    }

    setFieldErrors({});

    if (!supabaseConfigured) {
      setFormError(
        "Supabase environment keys are missing. Configure NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY to create an account."
      );
      return;
    }

    setIsSubmitting(true);

    try {
      const supabase = createSupabaseBrowserClient();
      const emailRedirectTo = `${window.location.origin}/auth/callback`;

      const { data, error } = await supabase.auth.signUp({
        email: parsed.data.email,
        password: parsed.data.password,
        options: {
          data: {
            full_name: parsed.data.fullName,
          },
          emailRedirectTo,
        },
      });

      if (error) {
        setFormError(mapSupabaseAuthError(error.message));
        setIsSubmitting(false);
        return;
      }

      if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        setFormError(
          "An account with this email already exists. Please sign in instead."
        );
        setIsSubmitting(false);
        return;
      }

      if (data.session) {
        router.replace(DEFAULT_AUTHENTICATED_PATH);
        router.refresh();
        return;
      }

      setConfirmationEmail(parsed.data.email);
      setIsSubmitting(false);
    } catch {
      setFormError("Unable to create your account right now. Please try again.");
      setIsSubmitting(false);
    }
  }

  if (confirmationEmail) {
    return (
      <div className="space-y-5">
        <Alert tone="success" title="Check your inbox to confirm your email">
          We sent a verification link to{" "}
          <span className="font-medium text-emerald-950">{confirmationEmail}</span>.
          Open the link to activate your SWAFFY SOLAR OS account.
        </Alert>

        <p className="text-xs leading-relaxed text-slate-600">
          Signing up creates your personal user account only. Company workspace
          onboarding will be enabled in the next release after live security
          verification completes.
        </p>

        <div className="flex flex-col gap-2.5 sm:flex-row">
          <Link
            href="/login"
            className={buttonClasses({ variant: "primary", fullWidth: true })}
          >
            Go to sign in
          </Link>
          <Button
            variant="secondary"
            fullWidth
            onClick={() => {
              setConfirmationEmail(null);
              setPassword("");
              setConfirmPassword("");
            }}
          >
            Use another email
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-4">
      {!supabaseConfigured ? (
        <Alert tone="warning" title="Sign up unavailable locally">
          Public Supabase keys are not configured in this environment.
        </Alert>
      ) : null}

      {formError ? <Alert tone="error">{formError}</Alert> : null}

      <Input
        id="signup-full-name"
        name="fullName"
        type="text"
        label="Full name"
        placeholder="Aarav Mehta"
        autoComplete="name"
        required
        value={fullName}
        disabled={isSubmitting}
        error={fieldErrors.fullName}
        onChange={(event) => {
          const value = event.target.value;
          setFullName(value);
          if (fieldErrors.fullName) {
            validateSingleField("fullName", {
              fullName: value,
              email,
              password,
              confirmPassword,
            });
          }
        }}
        onBlur={() =>
          validateSingleField("fullName", {
            fullName,
            email,
            password,
            confirmPassword,
          })
        }
      />

      <Input
        id="signup-email"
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
            validateSingleField("email", {
              fullName,
              email: value,
              password,
              confirmPassword,
            });
          }
        }}
        onBlur={() =>
          validateSingleField("email", {
            fullName,
            email,
            password,
            confirmPassword,
          })
        }
      />

      <PasswordInput
        id="signup-password"
        name="password"
        label="Password"
        hint="Min. 8 characters"
        placeholder="Create a strong password"
        autoComplete="new-password"
        required
        value={password}
        disabled={isSubmitting}
        error={fieldErrors.password}
        onChange={(event) => {
          const value = event.target.value;
          setPassword(value);
          if (fieldErrors.password) {
            validateSingleField("password", {
              fullName,
              email,
              password: value,
              confirmPassword,
            });
          }
        }}
        onBlur={() =>
          validateSingleField("password", {
            fullName,
            email,
            password,
            confirmPassword,
          })
        }
      />

      <PasswordInput
        id="signup-confirm-password"
        name="confirmPassword"
        label="Confirm password"
        placeholder="Re-enter your password"
        autoComplete="new-password"
        required
        value={confirmPassword}
        disabled={isSubmitting}
        error={fieldErrors.confirmPassword}
        onChange={(event) => {
          const value = event.target.value;
          setConfirmPassword(value);
          if (fieldErrors.confirmPassword) {
            validateSingleField("confirmPassword", {
              fullName,
              email,
              password,
              confirmPassword: value,
            });
          }
        }}
        onBlur={() =>
          validateSingleField("confirmPassword", {
            fullName,
            email,
            password,
            confirmPassword,
          })
        }
      />

      <p className="text-xs leading-relaxed text-slate-500">
        Creates your individual SWAFFY SOLAR OS user account. Company workspace
        setup happens in a separate step after authentication.
      </p>

      <div className="pt-1">
        <Button
          type="submit"
          fullWidth
          size="lg"
          isLoading={isSubmitting}
          loadingText="Creating account..."
        >
          Create account
        </Button>
      </div>
    </form>
  );
}
