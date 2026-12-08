// One collapsed row: a title, an optional muted second line, and a chevron. Opening it shows the children.
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

export function FoldRow({ title, detail, children, className = "" }: { title: string; detail?: string; children?: ReactNode; className?: string }) {
  return (
    <details className={`group border-t border-report-line ${className}`}>
      <summary className="flex min-h-11 cursor-pointer list-none items-start gap-3 rounded-md py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="mt-1 size-4 shrink-0 text-report-muted transition-transform group-open:rotate-90 motion-reduce:transition-none" />
        <span className="min-w-0 flex-1">
          <span className="block text-base font-medium">{title}</span>
          {detail ? <span className="mt-0.5 block text-sm text-report-muted">{detail}</span> : null}
        </span>
      </summary>
      {children ? <div className="pb-4 pl-7">{children}</div> : null}
    </details>
  );
}
