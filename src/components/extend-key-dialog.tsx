"use client"

import { useQueryClient } from "@tanstack/react-query"
import { AlertTriangle, CalendarClock, Loader2 } from "lucide-react"
import { useId, useState, type ReactNode } from "react"
import { toast } from "sonner"

import { api } from "@/lib/api-client"
import {
  expiryFor,
  formatExpiry,
  isLaterExpiry,
  KEY_DURATIONS,
  type KeyDuration,
} from "@/lib/key-expiry"
import type { KeyCredentials } from "@/lib/key-export"
import type { AccessKeyInfo } from "@/lib/types"
import { cn } from "@/lib/utils"

import { Button } from "./ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog"
import { Label } from "./ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select"

function SecretChoice({
  title,
  checked,
  disabled,
  onSelect,
  children,
}: {
  title: string
  checked: boolean
  disabled: boolean
  onSelect: () => void
  children: ReactNode
}) {
  const id = useId()
  return (
    <label
      className={cn(
        "flex items-start gap-3 rounded-lg border bg-background/40 p-3",
        checked && "border-primary",
        disabled && "opacity-60",
      )}
    >
      <input
        type="radio"
        name="key-secret-choice"
        className="mt-0.5 size-3.5 shrink-0 accent-[var(--primary)]"
        checked={checked}
        disabled={disabled}
        onChange={onSelect}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-description`}
      />
      <span className="space-y-1">
        <span id={`${id}-title`} className="block text-sm font-medium">
          {title}
        </span>
        <span
          id={`${id}-description`}
          className="block text-xs leading-relaxed text-muted-foreground"
        >
          {children}
        </span>
      </span>
    </label>
  )
}

export function ExtendKeyDialog({
  keyInfo,
  onClose,
  onCloseAutoFocus,
  onRotated,
}: {
  keyInfo: AccessKeyInfo
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
  onRotated: (credentials: KeyCredentials) => void
}) {
  const client = useQueryClient()
  // Fixed while the dialog is open, so the date shown is exactly the date sent.
  const [openedAt] = useState(() => Date.now())
  const [chosen, setChosen] = useState<KeyDuration>("90")
  const [rotateChosen, setRotateChosen] = useState(false)
  const [pending, setPending] = useState(false)
  const expired = keyInfo.status === "Expired"
  const rotate = expired || rotateChosen
  const options = KEY_DURATIONS.map((option) => {
    const expiresAt = expiryFor(option.value, openedAt)
    return {
      ...option,
      expiresAt,
      available: isLaterExpiry(expiresAt, keyInfo.expiresAt),
    }
  })
  const selected =
    options.find((option) => option.value === chosen && option.available) ??
    options.find((option) => option.available)
  async function extend() {
    if (!selected || pending) return
    setPending(true)
    try {
      // As with creation, keep one-time secrets out of React Query caches/storage.
      const extended = await api<KeyCredentials>(
        `/api/keys/${keyInfo.id}/extend`,
        {
          method: "POST",
          body: JSON.stringify({ expiresAt: selected.expiresAt, rotate }),
        },
      )
      onClose()
      if (rotate) {
        onRotated(extended)
        toast.success("Key extended and rotated. Update your CI secret now.")
      } else {
        toast.success("Expiry extended. The current secret keeps working.")
      }
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setPending(false)
      client.invalidateQueries({ queryKey: ["keys"] })
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value && !pending) onClose()
      }}
    >
      <DialogContent
        className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Extend expiry</DialogTitle>
          <DialogDescription className="break-words">
            Give {keyInfo.name} more time. Its name, grants, and Docker username
            stay the same.
          </DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-5"
          onSubmit={(event) => {
            event.preventDefault()
            void extend()
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="extend-expiry">New expiration</Label>
            <Select
              value={selected?.value ?? ""}
              onValueChange={(value) => setChosen(value as KeyDuration)}
              disabled={pending || !selected}
            >
              <SelectTrigger
                id="extend-expiry"
                aria-describedby="extend-expiry-help"
              >
                <SelectValue placeholder="Nothing to extend" />
              </SelectTrigger>
              <SelectContent>
                {options.map((option) => (
                  <SelectItem
                    key={option.value}
                    value={option.value}
                    disabled={!option.available}
                  >
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p
              id="extend-expiry-help"
              className="text-xs leading-relaxed text-muted-foreground"
            >
              {!selected
                ? "This key does not expire, so there is nothing to extend."
                : options.every((option) => option.available)
                  ? "Counted from now, not from the current expiry."
                  : "Counted from now. Choices that end before the current expiry are unavailable."}
            </p>
          </div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-lg border bg-background/40 p-3 text-xs">
            <dt className="text-muted-foreground">
              {expired ? "Expired" : "Current expiry"}
            </dt>
            <dd>{formatExpiry(keyInfo.expiresAt)}</dd>
            {selected && (
              <>
                <dt className="text-muted-foreground">New expiry</dt>
                <dd className="font-medium" aria-live="polite">
                  {formatExpiry(selected.expiresAt)}
                </dd>
              </>
            )}
          </dl>
          <fieldset className="space-y-2">
            <legend className="mb-2 text-sm font-medium">Secret</legend>
            <SecretChoice
              title="Keep the current secret"
              checked={!rotate}
              disabled={pending || expired}
              onSelect={() => setRotateChosen(false)}
            >
              {expired
                ? "Not available because this key has expired. Its old secret must not start working again."
                : "Only the date changes. Pipelines using this key keep working."}
            </SecretChoice>
            <SecretChoice
              title="Also rotate the secret"
              checked={rotate}
              disabled={pending}
              onSelect={() => setRotateChosen(true)}
            >
              Sets the new date and creates a new secret, shown once.
            </SecretChoice>
          </fieldset>
          <div aria-live="polite">
            {rotate && (
              <p className="flex items-start gap-2 text-xs leading-relaxed text-amber-300">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                {expired
                  ? "The old secret stays blocked. Update your CI secret manager with the new one."
                  : "The old secret stops working immediately. Pipelines fail to sign in until you update your CI secret manager."}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !selected}>
              {pending ? (
                <Loader2 className="animate-spin" />
              ) : (
                <CalendarClock />
              )}
              {rotate ? "Extend and rotate" : "Extend expiry"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
