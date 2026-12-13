export function mapQuotationDbError(
  message: string | undefined,
  code?: string
): string {
  if (code === "55P03") {
    return "This quotation is currently being updated by another operation. Please retry in a moment.";
  }

  if (!message) {
    return "Operation could not be completed. Please try again.";
  }

  const normalized = message.toLowerCase();

  if (
    normalized.includes("currently being submitted, transitioned, or deleted") ||
    normalized.includes("currently being updated by another operation") ||
    normalized.includes("changed concurrently while generating the pdf") ||
    normalized.includes("lock_not_available") ||
    code === "40001"
  ) {
    if (normalized.includes("earlier quotation snapshot")) {
      return "This PDF generation request token was already used for an earlier quotation snapshot. Please refresh and retry.";
    }
    return "This quotation is currently being updated by another operation. Please retry in a moment.";
  }

  if (normalized.includes("belongs to another user and cannot be replayed")) {
    return "This submission token belongs to another user and cannot be replayed.";
  }

  if (
    normalized.includes("different request parameters") ||
    normalized.includes("another quotation operation") ||
    normalized.includes("another quotation record") ||
    normalized.includes("submission token was already used")
  ) {
    return "This submission token was already used for another quotation, operation, or different parameters. Please retry with a fresh request.";
  }

  if (
    normalized.includes("atomic project conversion workflow") ||
    normalized.includes("same-company project created from this exact quotation") ||
    normalized.includes("valid same-company project")
  ) {
    return "Accepted quotations can only be converted through the atomic project conversion workflow.";
  }

  if (normalized.includes("advance amount cannot exceed")) {
    return "Advance amount cannot exceed the quotation grand total.";
  }

  if (normalized.includes("exceeds maximum quotation limit")) {
    return "Quotation amounts exceed the maximum permitted limit (₹1,000 Cr).";
  }

  if (normalized.includes("line item not found")) {
    return "Line item was not found on this quotation.";
  }

  if (normalized.includes("custom charge not found")) {
    return "Custom charge was not found on this quotation.";
  }

  if (normalized.includes("no longer eligible")) {
    return "The linked catalogue product is no longer eligible. Remove this item and add an active replacement product.";
  }

  if (normalized.includes("status changed concurrently")) {
    return "Quotation status changed concurrently before this update completed. Please refresh.";
  }

  if (normalized.includes("validity date has already expired")) {
    return "This quotation's validity date has already expired. Create a new revision to extend valid_until before sending.";
  }

  if (normalized.includes("passed its validity date")) {
    return "This quotation has passed its validity date and cannot be shared. Create a new revision with an updated validity date.";
  }

  if (normalized.includes("active customer share link already exists")) {
    return "An active customer proposal link already exists for this quotation. Revoke it or rotate with replace enabled.";
  }

  if (
    normalized.includes("only sent latest-revision quotations can receive customer share links") ||
    normalized.includes("only be created when quotation status is sent")
  ) {
    return "Only latest-revision quotations in Sent status can receive customer proposal share links.";
  }

  if (normalized.includes("superseded quotation revisions cannot be shared")) {
    return "Superseded quotation revisions cannot be shared with customers.";
  }

  if (normalized.includes("share link was not found")) {
    return "Customer share link was not found on this quotation.";
  }

  if (
    normalized.includes("share link expiry") ||
    normalized.includes("expires_at must be")
  ) {
    return "Share link expiry must be in the future and within the allowed validity window.";
  }

  if (
    normalized.includes("permission denied") ||
    normalized.includes("row-level security") ||
    code === "42501"
  ) {
    return "You do not have permission to perform this action in your active workspace.";
  }

  if (normalized.includes("confidential product cost or internal financial fields")) {
    return "Customer-facing quotation snapshots cannot contain confidential cost or internal financial fields.";
  }

  if (normalized.includes("archived company products")) {
    return "One or more linked products have been archived and must be replaced before submitting or approving.";
  }

  if (normalized.includes("unavailable company products")) {
    return "One or more linked products are currently unavailable and must be updated before submitting or approving.";
  }

  if (normalized.includes("not compatible with quotation segment")) {
    return "One or more selected products are not compatible with this quotation's segment.";
  }

  if (normalized.includes("minimum selling price")) {
    return "One or more product prices fall below the configured minimum selling price.";
  }

  if (normalized.includes("override catalogue unit pricing")) {
    return "Only owners, company admins, or sales managers can override catalogue unit prices, GST rates, or default discounts.";
  }

  if (normalized.includes("empty quotations with no line items")) {
    return "Add at least one line item or custom charge before submitting or approving this quotation.";
  }

  if (normalized.includes("do not reconcile")) {
    return "Quotation totals changed concurrently or do not reconcile with line items and charges. Please refresh and retry.";
  }

  if (
    normalized.includes("cannot be modified after quotation status leaves draft") ||
    normalized.includes("locked quotation fields")
  ) {
    return "Finalized quotations cannot be edited directly. Create a new revision instead.";
  }

  if (normalized.includes("only the latest revision")) {
    return "Only the latest revision of a quotation can be revised.";
  }

  if (normalized.includes("child revision already branches")) {
    return "A newer draft revision already exists for this quotation.";
  }

  if (normalized.includes("not found in your active workspace")) {
    return "Quotation was not found in your active workspace or you do not have access.";
  }

  if (
    normalized.includes("linked lead does not belong") ||
    normalized.includes("linked site survey does not belong") ||
    normalized.includes("linked solar calculation")
  ) {
    return "The linked lead, site survey, or solar calculation does not match this company and lead.";
  }

  if (
    normalized.includes("foreign key") ||
    code === "23503"
  ) {
    return "Cannot delete a record referenced by saved quotations or revisions.";
  }

  if (normalized.includes("duplicate key") || code === "23505") {
    return "A conflicting quotation record or revision number already exists. Please refresh and retry.";
  }

  if (normalized.includes("does not exist") || normalized.includes("schema cache")) {
    return "Quotation database tables or RPCs are not deployed yet. Apply migration 0012 first.";
  }

  return "Could not process quotation request right now. Please review your entries and try again.";
}
