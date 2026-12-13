import type { ReactNode } from "react";
import { WorkspaceChrome } from "@/components/layout/WorkspaceChrome";
import { Button } from "@/components/ui/Button";
import { signOutAction } from "@/lib/auth/actions";
import { ROLE_DEFINITIONS } from "@/lib/permissions/roles";
import {
  deriveCompanyMonogram,
  formatWorkspaceSegmentBadge,
  resolveSafeBrandAccent,
  sanitizeBrandHttpsLogoUrl,
} from "@/lib/workspace/branding";
import {
  resolveWorkspaceNavGroups,
  type WorkspaceNavKey,
} from "@/lib/workspace/navigation";
import type { ActiveWorkspaceSummary } from "@/lib/workspace/queries";

interface WorkspaceShellProps {
  workspace: ActiveWorkspaceSummary;
  activeNav: WorkspaceNavKey;
  children: ReactNode;
}

export function WorkspaceShell({
  workspace,
  activeNav,
  children,
}: WorkspaceShellProps) {
  const { company, membership, profile } = workspace;
  const roleLabel = ROLE_DEFINITIONS[membership.role]?.label ?? membership.role;
  const segmentLabel = formatWorkspaceSegmentBadge(company.businessType);
  const logoUrl = sanitizeBrandHttpsLogoUrl(company.logoUrl);
  const monogram = deriveCompanyMonogram(company.name);
  const brandAccent = resolveSafeBrandAccent(company.primaryColor);
  const navGroups = resolveWorkspaceNavGroups(membership.role);

  const signOutForm = (
    <form action={signOutAction}>
      <Button type="submit" variant="outline" size="sm" fullWidth>
        Sign out
      </Button>
    </form>
  );

  return (
    <WorkspaceChrome
      companyName={company.name}
      segmentLabel={segmentLabel}
      logoUrl={logoUrl}
      monogram={monogram}
      brandAccent={brandAccent}
      profileName={profile.fullName}
      profileEmail={profile.email}
      roleLabel={roleLabel}
      activeNav={activeNav}
      navGroups={navGroups}
      signOutSlot={signOutForm}
    >
      {children}
    </WorkspaceChrome>
  );
}
