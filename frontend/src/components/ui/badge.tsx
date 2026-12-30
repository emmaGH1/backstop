import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "font-mono-tech inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-0.5 text-[11px] font-medium tracking-[0.02em] whitespace-nowrap transition-colors",
  {
    variants: {
      variant: {
        default: "bg-[#18181B] text-[#E4E4E7] border-[#27272A]",
        outline: "bg-transparent text-[#A1A1AA] border-[#27272A]",
        secondary: "bg-white/[0.04] text-[#D4D4D8] border-white/10",
        pass: "bg-[#18181B] text-[#E4E4E7] border-[#27272A]",
        warn: "bg-[#18181B] text-[#E4E4E7] border-[#27272A]",
        fail: "bg-[#18181B] text-[#E4E4E7] border-[#27272A]",
      },
    },
    defaultVariants: {
      variant: "outline",
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {
  dotColor?: "pass" | "warn" | "fail" | "muted";
}

function Badge({ className, variant, dotColor, children, ...props }: BadgeProps) {
  const dotClass =
    dotColor === "pass"
      ? "bg-[#3ECF8E]"
      : dotColor === "warn"
      ? "bg-[#D4A75A]"
      : dotColor === "fail"
      ? "bg-[#F87171]"
      : dotColor === "muted"
      ? "bg-[#71717A]"
      : null;

  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props}>
      {dotClass && <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dotClass)} />}
      {children}
    </span>
  );
}

export { Badge, badgeVariants };
