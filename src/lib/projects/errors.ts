export function mapProjectDbError(
  message: string | undefined,
  code?: string
): string {
  if (!message) {
    return "Could not process project request right now. Please try again.";
  }

  const normalized = message.toLowerCase();

  if (
    normalized.includes("permission denied") ||
    normalized.includes("only company owners") ||
    normalized.includes("do not have permission") ||
    code === "42501"
  ) {
    return message;
  }

  if (normalized.includes("already been converted")) {
    return "This quotation has already been converted into a solar project.";
  }

  if (normalized.includes("only accepted quotations")) {
    return "Only accepted quotations can be converted into solar projects.";
  }

  if (normalized.includes("latest revision")) {
    return "Only the latest revision of an accepted quotation can be converted to a project.";
  }

  if (normalized.includes("complete or skip all prior epc stages")) {
    return message;
  }

  if (normalized.includes("mandatory epc stage") || normalized.includes("cannot be skipped") || normalized.includes("terminal")) {
    return message;
  }

  if (normalized.includes("cannot mark project completed while mandatory")) {
    return message;
  }

  if (
    normalized.includes("completed or cancelled projects") ||
    normalized.includes("team assignments cannot be modified") ||
    normalized.includes("stages cannot be modified")
  ) {
    return message;
  }

  if (normalized.includes("cannot overwrite or demote")) {
    return message;
  }

  if (normalized.includes("is already in") || normalized.includes("cannot transition stage")) {
    return message;
  }

  if (normalized.includes("blocked stages must resume")) {
    return "Blocked stages must resume to In Progress before marking Completed.";
  }

  if (normalized.includes("provide a clear reason")) {
    return message;
  }

  if (
    normalized.includes("active member") ||
    normalized.includes("assigned project manager must")
  ) {
    return message;
  }

  if (normalized.includes("expected completion date")) {
    return "Expected completion date cannot precede target start date.";
  }

  if (normalized.includes("was not found")) {
    return message;
  }

  if (
    normalized.includes("belongs to another user") ||
    normalized.includes("already used") ||
    normalized.includes("duplicate key") ||
    code === "23505"
  ) {
    return "A conflicting project or duplicate action token was detected. Please refresh and retry.";
  }

  if (
    normalized.includes("does not exist") ||
    normalized.includes("schema cache")
  ) {
    return "Projects database tables or RPCs are not deployed yet. Apply migrations 0015 through 0017 first.";
  }

  return "Could not process project request right now. Please review your entries and try again.";
}
