import { LockIcon } from "./icons";

export function Logo() {
  return (
    <span className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
      <span className="grid size-6 place-items-center rounded bg-text text-bg">
        <LockIcon className="size-3.5" />
      </span>
      Blindspot
    </span>
  );
}
