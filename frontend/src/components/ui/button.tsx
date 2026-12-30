import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "font-ui inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[6px] text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 cursor-pointer",
  {
    variants: {
      variant: {
        default: "bg-[#F2F4F8] text-[#0E0F12] border border-[#F2F4F8] hover:bg-white hover:border-white",
        outline:
          "bg-transparent text-[#F2F4F8] border border-white/15 hover:bg-[#1C1F28] hover:border-white/25",
        secondary:
          "bg-[#18181B] text-[#E4E4E7] border border-[#27272A] hover:bg-[#222226]",
        ghost:
          "bg-transparent text-[#A1A1AA] border border-transparent hover:bg-white/5 hover:text-[#F2F4F8]",
        link: "bg-transparent text-[#6C9EFF] hover:underline p-0 h-auto border-none",
      },
      size: {
        default: "h-9 px-4 py-2",
        sm: "h-8 px-3 text-[12.5px]",
        lg: "h-10 px-5 text-[13.5px]",
        icon: "h-8 w-8",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  }
);
Button.displayName = "Button";

export { Button, buttonVariants };
