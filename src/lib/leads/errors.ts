export function mapLeadModuleDbError(message: string | undefined): string {
  if (!message) {
    return "Operation could not be completed. Please try again.";
  }

  const normalized = message.toLowerCase();

  if (
    normalized.includes("permission denied") ||
    normalized.includes("row-level security")
  ) {
    return "You do not have permission to perform this action in the active workspace.";
  }

  if (normalized.includes("only managers or admins can reassign")) {
    return "Only owners, admins, or sales managers can reassign leads to another team member.";
  }

  if (normalized.includes("active member of the same company")) {
    return "The selected team member is not an active member of this company.";
  }

  if (
    normalized.includes("foreign key constraint") ||
    normalized.includes("violates foreign key") ||
    normalized.includes("23503")
  ) {
    return "This record is referenced by existing quotations or dependent records and cannot be deleted.";
  }

  if (normalized.includes("does not exist") || normalized.includes("schema cache")) {
    return "Leads & Site Surveys database tables are not deployed yet. Apply migration 0008 to Supabase first.";
  }

  return "Could not save changes right now. Please review your details and try again.";
}
