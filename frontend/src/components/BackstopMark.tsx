interface BackstopMarkProps {
  size?: number;
  className?: string;
}

export function BackstopMark({ size = 22, className = "" }: BackstopMarkProps) {
  return (
    <svg
      className={className}
      viewBox="0 0 40 40"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
    >
      <rect x="3" y="14" width="7" height="3.5" rx="0.8" fill="currentColor" fillOpacity="0.4" />
      <rect x="3" y="22.5" width="7" height="3.5" rx="0.8" fill="currentColor" fillOpacity="0.7" />
      <rect className="cursor-stroke" x="14" y="9" width="5.5" height="22" rx="1" fill="currentColor" />
      <path d="M24 6h10v28H24v-3.5h6V9.5h-6z" fill="currentColor" />
    </svg>
  );
}
