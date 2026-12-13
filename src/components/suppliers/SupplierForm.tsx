"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Textarea } from "@/components/ui/Textarea";
import {
  createSupplierAction,
  updateSupplierAction,
} from "@/lib/products/actions";
import type { Tables } from "@/types/database";

interface SupplierFormProps {
  mode: "create" | "edit";
  supplier?: Tables<"suppliers">;
  onCancel?: () => void;
  onSaved?: () => void;
}

export function SupplierForm({
  mode,
  supplier,
  onCancel,
  onSaved,
}: SupplierFormProps) {
  const router = useRouter();
  const [supplierName, setSupplierName] = useState(
    supplier?.supplier_name ?? ""
  );
  const [contactPerson, setContactPerson] = useState(
    supplier?.contact_person ?? ""
  );
  const [phone, setPhone] = useState(supplier?.phone ?? "");
  const [email, setEmail] = useState(supplier?.email ?? "");
  const [gstin, setGstin] = useState(supplier?.gstin ?? "");
  const [address, setAddress] = useState(supplier?.address ?? "");
  const [notes, setNotes] = useState(supplier?.notes ?? "");

  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    status: "ok" | "error";
    message: string;
  } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const inFlightRef = useRef(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (inFlightRef.current || isSubmitting) {
      return;
    }

    inFlightRef.current = true;
    setIsSubmitting(true);
    setFieldErrors({});
    setFeedback(null);

    const payload = {
      supplierName,
      contactPerson,
      phone,
      email,
      gstin,
      address,
      notes,
    };

    try {
      const res =
        mode === "create"
          ? await createSupplierAction(payload)
          : await updateSupplierAction(supplier!.id, payload);

      if (res.status === "validation_error") {
        setFieldErrors(res.fieldErrors);
        setFeedback({ status: "error", message: res.message });
      } else if (res.status === "error") {
        setFeedback({ status: "error", message: res.message });
      } else {
        setFeedback({ status: "ok", message: res.message });
        if (mode === "create") {
          router.push("/suppliers");
          router.refresh();
        } else {
          router.refresh();
          onSaved?.();
        }
      }
    } catch {
      setFeedback({
        status: "error",
        message: "Network error while saving supplier.",
      });
    } finally {
      inFlightRef.current = false;
      setIsSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {feedback ? (
        <Alert
          tone={feedback.status === "ok" ? "success" : "error"}
          title={feedback.status === "ok" ? "Saved" : "Unable to save supplier"}
        >
          {feedback.message}
        </Alert>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2">
        <Input
          id="supplier-name"
          required
          disabled={isSubmitting}
          label="Supplier name"
          placeholder="e.g. SunGrid Distributors Pvt. Ltd."
          value={supplierName}
          error={fieldErrors.supplierName}
          onChange={(e) => setSupplierName(e.target.value)}
        />
        <Input
          id="supplier-contact"
          disabled={isSubmitting}
          label="Contact person"
          placeholder="Optional"
          value={contactPerson}
          error={fieldErrors.contactPerson}
          onChange={(e) => setContactPerson(e.target.value)}
        />
        <Input
          id="supplier-phone"
          disabled={isSubmitting}
          label="Phone"
          placeholder="Optional"
          value={phone}
          error={fieldErrors.phone}
          onChange={(e) => setPhone(e.target.value)}
        />
        <Input
          id="supplier-email"
          type="email"
          disabled={isSubmitting}
          label="Email"
          placeholder="Optional"
          value={email}
          error={fieldErrors.email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Input
          id="supplier-gstin"
          disabled={isSubmitting}
          label="GSTIN"
          hint="Optional 15-char Indian GSTIN"
          placeholder="e.g. 27ABCDE1234F1Z5"
          value={gstin}
          error={fieldErrors.gstin}
          onChange={(e) => setGstin(e.target.value)}
        />
        <Input
          id="supplier-address"
          disabled={isSubmitting}
          label="Address"
          placeholder="City, State or warehouse address"
          value={address}
          error={fieldErrors.address}
          onChange={(e) => setAddress(e.target.value)}
        />
      </div>

      <Textarea
        id="supplier-notes"
        disabled={isSubmitting}
        label="Supplier notes"
        hint="Optional payment terms, lead times, or warranty contacts"
        value={notes}
        error={fieldErrors.notes}
        onChange={(e) => setNotes(e.target.value)}
      />

      <div className="flex flex-wrap items-center justify-end gap-3">
        {onCancel ? (
          <Button
            type="button"
            variant="ghost"
            disabled={isSubmitting}
            onClick={onCancel}
          >
            Cancel
          </Button>
        ) : null}
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting
            ? "Saving..."
            : mode === "create"
              ? "Add Supplier"
              : "Save Supplier Changes"}
        </Button>
      </div>
    </form>
  );
}
