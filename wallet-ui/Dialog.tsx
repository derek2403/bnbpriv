import { useRef, useEffect } from "react";
import { X } from "lucide-react";
export default function Dialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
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
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <article>
        <div className="dialogTitle">
          <h2>{title}</h2>
          <button className="round" aria-label="Close" onClick={close}>
            <X />
          </button>
        </div>
        {children}
      </article>
    </dialog>
  );
}
