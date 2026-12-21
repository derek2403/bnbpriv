type Props = { className?: string };
const base = { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, "aria-hidden": true } as const;

export const LockIcon = ({ className }: Props) => (
  <svg {...base} className={className}><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>
);
export const EyeIcon = ({ className }: Props) => (
  <svg {...base} className={className}><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="2" /></svg>
);
export const ChevronIcon = ({ className }: Props) => (
  <svg {...base} className={className}><path d="m4 6 4 4 4-4" /></svg>
);
export const PencilIcon = ({ className }: Props) => (
  <svg {...base} className={className}><path d="m10.5 2.5 3 3L6 13H3v-3l7.5-7.5Z" /></svg>
);
export const CloseIcon = ({ className }: Props) => (
  <svg {...base} className={className}><path d="m4 4 8 8M12 4l-8 8" /></svg>
);
