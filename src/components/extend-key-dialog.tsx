"use client"

import { useQueryClient } from "@tanstack/react-query"
import { AlertTriangle, CalendarClock, Loader2 } from "lucide-react"
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { toast } from "sonner"

import { api, ApiError } from "@/lib/api-client"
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

type LostReply = {
  // When the key list was last loaded before the failure.
  listedAt: number
  error: string
  rotate: boolean
  wasExpired: boolean
  previousExpiresAt: string | null
}

// Shown when a request may or may not have been saved.
function LostReplyMessage({
  lost,
  keyInfo,
  refreshed,
}: {
  lost: LostReply
  keyInfo: AccessKeyInfo
  refreshed: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  // Where the dialog was last scrolled to, by this component or by the user.
  const position = useRef(0)
  const revealedAt = useRef<number | null>(null)
  useEffect(() => {
    const dialog = ref.current?.closest('[role="dialog"]')
    if (!dialog) return
    const onScroll = () => (position.current = dialog.scrollTop)
    dialog.addEventListener("scroll", onScroll)
    return () => dialog.removeEventListener("scroll", onScroll)
  }, [])
  // On short screens, show this message together with the buttons below it. The
  // refreshed advice can be longer, so repeat this unless the user has scrolled.
  useLayoutEffect(() => {
    const alert = ref.current
    const dialog = alert?.closest('[role="dialog"]')
    if (!alert || !dialog) return
    if (refreshed && position.current !== revealedAt.current) return
    const top =
      alert.getBoundingClientRect().top - dialog.getBoundingClientRect().top
    // Stops at the end, or earlier if the start of a long message would be cut off.
    dialog.scrollTop += top - 24
    position.current = revealedAt.current = dialog.scrollTop
  }, [lost.listedAt, refreshed])
  useEffect(() => ref.current?.focus({ preventScroll: true }), [lost.listedAt])
  const unchanged = refreshed && keyInfo.expiresAt === lost.previousExpiresAt
  function advice() {
    if (!lost.rotate)
      return "The expiry may already have changed. Check the current expiry before trying again."
    if (refreshed && keyInfo.status === "Expired")
      return "The key is still expired, so the change was probably not saved. Try again to get a new secret."
    if (lost.wasExpired)
      return refreshed
        ? "The key may already have a new secret, and the old one stays blocked. Close this and use Rotate to get a new secret."
        : "The key may already have a new secret, and the old one stays blocked."
    if (unchanged)
      return "The expiry has not changed, so you can try again. If the old secret has stopped working, close this and use Rotate to get a new secret."
    return "The key may already have a new secret, and the old one may have stopped working. Close this and use Rotate to get a new secret."
  }
  return (
    <div
      ref={ref}
      role="alert"
      tabIndex={-1}
      className="flex items-start gap-2 rounded-lg border border-amber-300/40 bg-amber-300/5 p-3 text-xs leading-relaxed text-amber-300 outline-none"
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      <div className="space-y-1">
        <p className="font-medium">{lost.error}</p>
        <p>{advice()}</p>
        <p>
          {refreshed
            ? `Current expiry: ${formatExpiry(keyInfo.expiresAt)}`
            : "Checking the current expiry…"}
        </p>
      </div>
    </div>
  )
}

export function ExtendKeyDialog({
  keyInfo,
  refreshedAt,
  onClose,
  onCloseAutoFocus,
  onRotated,
}: {
  keyInfo: AccessKeyInfo
  refreshedAt: number
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
  onRotated: (credentials: KeyCredentials) => void
}) {
  const client = useQueryClient()
  // Fixed while the dialog is open, so the date shown is exactly the date sent.
  const [openedAt] = useState(() => Date.now())
  const [chosen, setChosen] = useState<KeyDuration | null>(() => {
    // Only the user may choose "No expiration", even if nothing else is left.
    const defaults: KeyDuration[] = ["90", "365"]
    return (
      defaults.find((value) =>
        isLaterExpiry(expiryFor(value, openedAt), keyInfo.expiresAt),
      ) ?? null
    )
  })
  const [cleared, setCleared] = useState(false)
  const [rotateChosen, setRotateChosen] = useState(false)
  const [pending, setPending] = useState(false)
  const [lost, setLost] = useState<LostReply | null>(null)
  const refreshed = lost !== null && refreshedAt > lost.listedAt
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
  const selected = options.find(
    (option) => option.value === chosen && option.available,
  )
  const extendable = options.some((option) => option.available)
  // Never fall back to another duration: only the user may choose a longer one.
  if (chosen && !selected) {
    setChosen(null)
    setCleared(true)
  }
  const needsChoice = extendable && !selected
  const blocked = pending || !selected || (lost !== null && !refreshed)
  async function extend() {
    if (blocked || !selected) return
    setPending(true)
    // Keep this choice if a refresh shows that the key is no longer expired.
    setRotateChosen(rotate)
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
        toast.success(
          lost?.rotate
            ? "Expiry extended. If the old secret has stopped working, use Rotate."
            : "Expiry extended. The current secret keeps working.",
        )
      }
    } catch (error) {
      if (error instanceof ApiError && error.status < 500)
        toast.error(error.message)
      else
        // Compare with the state before the first uncertain request, so a later
        // one cannot hide that the secret may already have changed.
        setLost({
          listedAt: client.getQueryState(["keys"])?.dataUpdatedAt ?? 0,
          error:
            error instanceof ApiError
              ? error.message
              : "No reply from Dockyard.",
          rotate: rotate || Boolean(lost?.rotate),
          wasExpired: lost?.wasExpired ?? expired,
          previousExpiresAt: lost?.previousExpiresAt ?? keyInfo.expiresAt,
        })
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
              disabled={pending || !extendable}
            >
              <SelectTrigger
                id="extend-expiry"
                aria-describedby="extend-expiry-help"
              >
                <SelectValue
                  placeholder={
                    extendable ? "Choose a new expiration" : "Nothing to extend"
                  }
                />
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
              {!extendable
                ? "This key does not expire, so there is nothing to extend."
                : needsChoice
                  ? cleared
                    ? "Your earlier choice would not extend the current expiry. Choose again."
                    : 'This key already lasts for another year or more, so "No expiration" is the only longer choice.'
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
                : lost?.rotate
                  ? "Only the date changes. This does not bring back a secret that has stopped working."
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
            {rotate && !lost?.rotate && (
              <p className="flex items-start gap-2 text-xs leading-relaxed text-amber-300">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                {expired
                  ? "The old secret stays blocked. Update your CI secret manager with the new one."
                  : "The old secret stops working immediately. Pipelines fail to sign in until you update your CI secret manager."}
              </p>
            )}
          </div>
          {lost && (
            <LostReplyMessage
              lost={lost}
              keyInfo={keyInfo}
              refreshed={refreshed}
            />
          )}
          <div>
            {needsChoice && (
              <p
                id="extend-needs-choice"
                className="text-xs leading-relaxed text-muted-foreground sm:text-right"
              >
                To extend this key, choose a new expiration above.
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={onClose}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={blocked}
                aria-describedby={
                  needsChoice ? "extend-needs-choice" : undefined
                }
              >
                {pending ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <CalendarClock />
                )}
                {rotate ? "Extend and rotate" : "Extend expiry"}
              </Button>
            </DialogFooter>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
