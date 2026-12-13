import "server-only";
import type { CompanyRole, MembershipStatus } from "./roles";
import { hasAnyPermission, hasPermission, type Permission } from "./permissions";

export interface WorkspaceAuthorizationContext {
  userId: string;
  companyId: string;
  role: CompanyRole;
  status: MembershipStatus;
}

export class AuthorizationError extends Error {
  readonly statusCode = 403;

  constructor(message = "You do not have permission to perform this action.") {
    super(message);
    this.name = "AuthorizationError";
  }
}

/**
 * Server-side authorization guard.
 *
 * IMPORTANT:
 * TypeScript permission guards are application-level checks and NEVER replace
 * PostgreSQL Row Level Security (RLS). Every sensitive server action or route
 * must verify active membership here AND execute queries through an RLS-enforced
 * or strictly validated server context.
 */
export function requireActiveWorkspacePermission(
  context: WorkspaceAuthorizationContext | null | undefined,
  permission: Permission
): WorkspaceAuthorizationContext {
  if (!context || context.status !== "active") {
    throw new AuthorizationError("Active company membership is required.");
  }

  if (!hasPermission(context.role, permission)) {
    throw new AuthorizationError(
      `Missing required permission (${permission}) for role ${context.role}.`
    );
  }

  return context;
}

export function requireAnyActiveWorkspacePermission(
  context: WorkspaceAuthorizationContext | null | undefined,
  permissions: readonly Permission[]
): WorkspaceAuthorizationContext {
  if (!context || context.status !== "active") {
    throw new AuthorizationError("Active company membership is required.");
  }

  if (!hasAnyPermission(context.role, permissions)) {
    throw new AuthorizationError(
      `Missing one of required permissions (${permissions.join(", ")}) for role ${context.role}.`
    );
  }

  return context;
}
