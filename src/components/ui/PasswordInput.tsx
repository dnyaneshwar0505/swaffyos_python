"use client";

import { useState } from "react";
import { Input, type InputProps } from "@/components/ui/Input";

type PasswordInputProps = Omit<InputProps, "type" | "trailingElement">;

export function PasswordInput(props: PasswordInputProps) {
  const [visible, setVisible] = useState(false);

  return (
    <Input
      {...props}
      type={visible ? "text" : "password"}
      trailingElement={
        <button
          type="button"
          onClick={() => setVisible((prev) => !prev)}
          aria-label={visible ? "Hide password" : "Show password"}
          aria-pressed={visible}
          className="rounded px-2 py-1 text-xs font-medium text-[#6B706B] hover:bg-[#F5F2EB] hover:text-[#1A1D1B] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#164E33]"
        >
          {visible ? "Hide" : "Show"}
        </button>
      }
    />
  );
}
