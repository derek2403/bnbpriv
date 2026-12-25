// A longer explanation behind one line: the screen says the short version, and this opens the rest. A plain <details>,
// so it works with a keyboard and a screen reader says whether it is open. Styles: explain.css.
import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";

export default function Explain({ summary, children, className = "" }: { summary: ReactNode; children: ReactNode; className?: string }) {
  return (
    <details className={className ? `explain ${className}` : "explain"}>
      <summary>
        <span>{summary}</span>
        <ChevronDown size={16} aria-hidden />
      </summary>
      <div className="explainBody">{children}</div>
    </details>
  );
}
