import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { ProjectDetailClient } from "@/components/projects/ProjectDetailClient";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasAnyPermission } from "@/lib/permissions";
import { getProjectDetail } from "@/lib/projects/queries";

export const metadata: Metadata = {
  title: "Project Detail | SWAFFY SOLAR OS",
  description:
    "Manage EPC solar execution stages, blocker tracking, project team assignments, and commissioning milestones.",
};

interface ProjectDetailPageProps {
  params: Promise<{ id: string }>;
}

export default async function ProjectDetailPage({
  params,
}: ProjectDetailPageProps) {
  const { id } = await params;
  const user = await requireAuthenticatedUser(`/projects/${id}`);
  const ctx = await getActiveModuleContext(user);

  if (ctx.status === "needs_onboarding") {
    redirect(ONBOARDING_PATH);
  }
  if (ctx.status === "error") {
    return (
      <main className="mx-auto max-w-2xl px-4 py-12">
        <Alert tone="error">{ctx.message}</Alert>
      </main>
    );
  }

  const { workspace, authContext } = ctx;
  const canReadProjects = hasAnyPermission(authContext.role, [
    "projects:read_all",
    "projects:read_assigned",
  ]);

  if (!canReadProjects) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="projects">
        <div className="space-y-4">
          <Alert tone="info" title="Project access restricted">
            Your role ({workspace.membership.role}) does not include permission
            to view projects.
          </Alert>
          <Link
            href="/workspace"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Back to dashboard
          </Link>
        </div>
      </WorkspaceShell>
    );
  }

  const detailResult = await getProjectDetail(authContext, id);
  if (detailResult.status === "migration_pending") {
    return (
      <WorkspaceShell workspace={workspace} activeNav="projects">
        <div className="space-y-4">
          <Alert tone="info" title="Projects module setup pending deployment">
            The database migrations for EPC projects are staged locally and not yet deployed to this database environment.
          </Alert>
          <Link
            href="/projects"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Back to projects
          </Link>
        </div>
      </WorkspaceShell>
    );
  }
  if (detailResult.status === "error") {
    return (
      <WorkspaceShell workspace={workspace} activeNav="projects">
        <div className="space-y-4">
          <Alert tone="error" title="Unable to load project">
            {detailResult.message}
          </Alert>
          <Link
            href="/projects"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Back to projects
          </Link>
        </div>
      </WorkspaceShell>
    );
  }
  if (detailResult.status === "not_found") {
    notFound();
  }

  return (
    <WorkspaceShell workspace={workspace} activeNav="projects">
      <ProjectDetailClient detail={detailResult.data} />
    </WorkspaceShell>
  );
}
