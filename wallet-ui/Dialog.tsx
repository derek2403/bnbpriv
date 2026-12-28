import { useRef, useEffect } from "react";
import { X } from "lucide-react";

/**
 * A sheet (direction C): a plate that slides up from the bottom on a phone, with a grab bar, and pops in centred on
 * wide screens (wallet.css, dialog rules). Escape, the close key and a press on the backdrop close it.
 * `className` adds a screen's own class to the <dialog> (e.g. "gasSheet"); `wide` allows up to 560 px.
 */
export default function Dialog({
  title,
  close,
  className = "",
  wide = false,
  children,
}: {
  title: string;
  close: () => void;
  className?: string;
  wide?: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      aria-label={title}
      ref={ref}
      className={`sheet${wide ? " wide" : ""} ${className}`.trim()}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <span className="sheetGrab" aria-hidden />
      <article>
        <div className="dialogTitle">
          <h2>{title}</h2>
          <button className="key icon sm round" aria-label="Close" onClick={close}>
            <X size={18} />
          </button>
        </div>
        {children}
      </article>
    </dialog>
  );
}
