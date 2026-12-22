import Image from "next/image"

import { cn } from "@/lib/utils"

export function Logo({
  compact = false,
  className,
}: {
  compact?: boolean
  className?: string
}) {
  return (
    <div className={cn("flex items-center gap-3", className)}>
      <Image
        src="/favicon.svg"
        alt=""
        width={36}
        height={36}
        unoptimized
        loading="eager"
        className="size-9"
      />
      {!compact && (
        <div>
          <span className="text-lg font-semibold tracking-tight">
            dockyard<span className="text-primary">.</span>
          </span>
          <p className="mt-0.5 text-[9px] font-medium tracking-[0.18em] text-muted-foreground uppercase">
            Container registry
          </p>
        </div>
      )}
    </div>
  )
}
