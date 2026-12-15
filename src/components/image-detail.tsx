"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Download,
  HardDrive,
  Layers3,
  Loader2,
  PackageOpen,
  Search,
  Settings2,
  ShieldCheck,
  Tag,
  Terminal,
  Trash2,
} from "lucide-react"
import Link from "next/link"
import { useState } from "react"
import { toast } from "sonner"

import { DeleteResourceDialog } from "@/components/delete-resource-dialog"
import { DescriptionEditor } from "@/components/description-editor"
import { LogoEditor } from "@/components/logo-editor"
import { PULL_COUNT_DESCRIPTION, PullCount } from "@/components/pull-count"
import { ResourceIcon } from "@/components/resource-icon"
import {
  CommandBlock,
  CopyButton,
  ErrorState,
  TableSkeleton,
  VisibilityBadge,
} from "@/components/shared"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useSession } from "@/hooks/use-session"
import { api } from "@/lib/api-client"
import { MAX_DESCRIPTION_LENGTH } from "@/lib/description"
import type { ImageTag, Repository, Visibility } from "@/lib/types"
import { formatBytes, timeAgo } from "@/lib/utils"

type Detail = {
  repository: Repository
  images: ImageTag[]
  total: number
  page: number
  canWrite: boolean
}

function RepositorySettings({ repository }: { repository: Repository }) {
  const [description, setDescription] = useState(repository.description)
  const [visibility, setVisibility] = useState<Visibility>(
    repository.visibility,
  )
  const client = useQueryClient()
  const mutation = useMutation({
    mutationFn: () =>
      api(`/api/repositories/${repository.name}`, {
        method: "PATCH",
        body: JSON.stringify({ description, visibility }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["repository", repository.name] })
      client.invalidateQueries({ queryKey: ["repositories"] })
      client.invalidateQueries({ queryKey: ["projects"] })
      client.invalidateQueries({ queryKey: ["project"] })
      client.invalidateQueries({ queryKey: ["popular"] })
      toast.success("Repository settings saved.")
    },
    onError: (error) => toast.error(error.message),
  })
  return (
    <Card className="max-w-2xl">
      <CardHeader>
        <CardTitle className="text-base">Repository settings</CardTitle>
        <p className="text-xs text-muted-foreground">
          Control how this repository appears and who can pull it.
        </p>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            mutation.mutate()
          }}
          className="space-y-5"
        >
          <div className="space-y-2">
            <Label htmlFor="description">Description</Label>
            <Textarea
              id="description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={MAX_DESCRIPTION_LENGTH}
              placeholder="Describe your image…"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="visibility">Visibility</Label>
            <Select
              value={visibility}
              disabled={repository.projectVisibility === "private"}
              onValueChange={(value) => setVisibility(value as Visibility)}
            >
              <SelectTrigger id="visibility">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="public">
                  Public — anyone can browse and pull
                </SelectItem>
                <SelectItem value="private">
                  Private — signed-in users only
                </SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {repository.projectVisibility === "private" &&
                "This project is private, so every image requires sign-in. "}
              Changing to private prevents new guest tokens. Previously issued
              pull tokens expire within 5 minutes. Already downloaded images
              cannot be revoked.
            </p>
          </div>
          <Button disabled={mutation.isPending} type="submit">
            {mutation.isPending && <Loader2 className="animate-spin" />}Save
            changes
          </Button>
        </form>
      </CardContent>
    </Card>
  )
}

export default function ImageDetail({ name }: { name: string }) {
  const [search, setSearch] = useState("")
  const [page, setPage] = useState(1)
  const [deleting, setDeleting] = useState<ImageTag | null>(null)
  const client = useQueryClient()
  const { data: session } = useSession()
  const query = useQuery({
    queryKey: ["repository", name, page, search],
    queryFn: () =>
      api<Detail>(
        `/api/repositories/${name}?page=${page}&search=${encodeURIComponent(search)}`,
      ),
    refetchInterval: 60000,
  })
  const remove = useMutation({
    mutationFn: () =>
      api(`/api/repositories/${name}`, {
        method: "DELETE",
        body: JSON.stringify({ digest: deleting?.digest }),
      }),
    onSuccess: () => {
      setDeleting(null)
      client.invalidateQueries({ queryKey: ["repository", name] })
      client.invalidateQueries({ queryKey: ["repositories"] })
      client.invalidateQueries({ queryKey: ["projects"] })
      client.invalidateQueries({ queryKey: ["project"] })
      client.invalidateQueries({ queryKey: ["popular"] })
      toast.success("Image manifest deleted.")
    },
    onError: (error) => toast.error(error.message),
  })
  const host = session?.registryHost ?? "localhost:3000"
  if (query.isPending)
    return (
      <Card>
        <TableSkeleton />
      </Card>
    )
  if (query.isError)
    return (
      <div className="space-y-6">
        <Button asChild variant="ghost">
          <Link href="/repositories">
            <ArrowLeft />
            Back to repositories
          </Link>
        </Button>
        <ErrorState
          message={query.error.message}
          retry={() => query.refetch()}
        />
      </div>
    )
  const { repository, images, total, canWrite } = query.data
  return (
    <div className="page-enter space-y-6">
      <Link
        href={
          repository.projectName
            ? `/projects/${repository.projectName}`
            : "/repositories"
        }
        className="flex w-fit items-center gap-2 text-xs text-muted-foreground hover:text-primary"
      >
        <ArrowLeft className="size-3.5" />
        {repository.projectName
          ? `Project ${repository.projectName}`
          : "All images"}
      </Link>
      <div className="flex flex-wrap items-center gap-4">
        <ResourceIcon
          kind="image"
          name={name}
          logoUrl={repository.logoUrl}
          className="size-12 rounded-xl border-primary/20 bg-primary/5"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight break-all">
              {name}
            </h1>
            <VisibilityBadge visibility={repository.visibility} />
            {repository.legacy && (
              <Badge variant="secondary">Legacy path</Badge>
            )}
          </div>
          <p className="mt-1.5 text-sm break-words whitespace-pre-wrap text-muted-foreground">
            {repository.description || "A home for your container image."}
          </p>
        </div>
        <Badge variant="secondary">
          <Tag className="size-3" />
          {repository.tagCount} tags
        </Badge>
        <PullCount count={repository.pullCount} label="Image pull count" />
        {canWrite && (
          <LogoEditor kind="image" name={name} logoUrl={repository.logoUrl} />
        )}
        {canWrite && (
          <DescriptionEditor
            kind="image"
            name={name}
            description={repository.description}
          />
        )}
      </div>
      <Tabs defaultValue="tags">
        <TabsList className="w-full justify-start">
          <TabsTrigger value="tags">
            <Tag className="size-3.5" />
            Image tags
          </TabsTrigger>
          <TabsTrigger value="pull">
            <Terminal className="size-3.5" />
            Usage
          </TabsTrigger>
          {canWrite && (
            <TabsTrigger value="settings">
              <Settings2 className="size-3.5" />
              Settings
            </TabsTrigger>
          )}
        </TabsList>
        <TabsContent value="tags">
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
            <div className="min-w-0 space-y-4">
              <div className="relative">
                <Search className="absolute top-2.5 left-3 size-4 text-muted-foreground" />
                <Input
                  className="pl-9"
                  placeholder="Find a tag…"
                  aria-label="Search image tags"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value)
                    setPage(1)
                  }}
                />
              </div>
              {images.length ? (
                images.map((image) => (
                  <Card key={image.name} className="overflow-hidden">
                    <div className="flex items-center justify-between gap-3 border-b px-5 py-4">
                      <div className="flex items-center gap-2.5">
                        <Tag className="size-4 text-primary" />
                        <span className="font-mono text-sm font-medium">
                          {image.name}
                        </span>
                        {image.name === "latest" && <Badge>Latest</Badge>}
                      </div>
                      {canWrite && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-red-400"
                          aria-label={`Delete ${image.name}`}
                          onClick={() => setDeleting(image)}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      )}
                    </div>
                    <CardContent className="space-y-4 pt-4">
                      <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-muted-foreground">
                        <PullCount
                          count={image.pullCount}
                          label={`Pulls for tag ${image.name}`}
                        />
                        <span className="flex items-center gap-1.5">
                          <HardDrive className="size-3.5" />
                          {formatBytes(image.size)} stored image data
                        </span>
                        <span className="flex items-center gap-1.5">
                          <Layers3 className="size-3.5" />
                          {image.platforms.length
                            ? image.platforms.join(", ")
                            : "Platform not specified"}
                        </span>
                        {image.created && (
                          <span
                            title={new Date(image.created).toLocaleString()}
                          >
                            Built {timeAgo(image.created)}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] text-muted-foreground">
                          DIGEST
                        </span>
                        <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
                          {image.digest}
                        </code>
                        <CopyButton
                          value={image.digest}
                          className="size-6 text-muted-foreground [&_svg]:size-3"
                        />
                      </div>
                      <CommandBlock
                        command={`docker pull ${host}/${name}:${image.name}`}
                      />
                    </CardContent>
                  </Card>
                ))
              ) : (
                <Card>
                  <div className="flex flex-col items-center px-6 py-12 text-center">
                    <PackageOpen className="mb-4 size-9 text-primary/70" />
                    <h2 className="font-medium">
                      {search
                        ? "No matching tags"
                        : "Ready for your first image"}
                    </h2>
                    <p className="mt-2 max-w-sm text-sm text-muted-foreground">
                      {search
                        ? "Try another search term."
                        : "Your repository is configured. Push an image from your Docker CLI to see it here."}
                    </p>
                    {!search && (
                      <div className="mt-5 w-full max-w-lg">
                        <CommandBlock
                          command={`docker push ${host}/${name}:latest`}
                        />
                      </div>
                    )}
                  </div>
                </Card>
              )}
              {total > 10 && (
                <div className="flex items-center justify-between pt-2">
                  <span className="text-xs text-muted-foreground">
                    Page {page} of {Math.ceil(total / 10)} · {total} tags
                  </span>
                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={page <= 1}
                      onClick={() => setPage(page - 1)}
                    >
                      <ChevronLeft />
                      Previous
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={page * 10 >= total}
                      onClick={() => setPage(page + 1)}
                    >
                      Next
                      <ChevronRight />
                    </Button>
                  </div>
                </div>
              )}
            </div>
            <div className="space-y-5">
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <Download className="size-4 text-primary" />
                    Pull this image
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="mb-4 text-xs leading-relaxed text-muted-foreground">
                    {repository.visibility === "public"
                      ? "This repository is public. No sign-in required to pull."
                      : "Sign in to Docker with your Dockyard account before pulling."}
                  </p>
                  {repository.visibility === "private" && (
                    <div className="mb-2">
                      <CommandBlock command={`docker login ${host}`} />
                    </div>
                  )}
                  <CommandBlock
                    command={`docker pull ${host}/${name}:${repository.tags.includes("latest") ? "latest" : (repository.tags[0] ?? "latest")}`}
                  />
                </CardContent>
              </Card>
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    Repository information
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4 text-xs">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Visibility</span>
                    <span className="capitalize">{repository.visibility}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Image tags</span>
                    <span>{repository.tagCount}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">Pulls</span>
                    <span title={PULL_COUNT_DESCRIPTION}>
                      {repository.pullCount.toLocaleString("en-US")}
                    </span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Counts external tag lookups since tracking was enabled, not
                    verified completed downloads. Repeats by one client within a
                    minute count once; digest-only pulls and internal UI reads
                    are excluded.
                  </p>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Format</span>
                    <span>Docker / OCI</span>
                  </div>
                  <div className="border-t pt-4">
                    <p className="flex items-center gap-1.5 leading-relaxed text-muted-foreground">
                      <ShieldCheck className="size-3.5 shrink-0 text-primary" />
                      {canWrite
                        ? "You have read and write access."
                        : "You have read-only access."}
                    </p>
                  </div>
                </CardContent>
              </Card>
            </div>
          </div>
        </TabsContent>
        <TabsContent value="pull">
          <Card className="max-w-3xl">
            <CardHeader>
              <CardTitle className="text-base">Use this repository</CardTitle>
              <p className="text-xs text-muted-foreground">
                Compatible with Docker, Podman, containerd, and other OCI
                clients.
              </p>
            </CardHeader>
            <CardContent className="space-y-6">
              <div>
                <h3 className="mb-3 text-sm font-medium">
                  1. Authenticate{" "}
                  {repository.visibility === "public" && (
                    <span className="font-normal text-muted-foreground">
                      (optional for public pulls)
                    </span>
                  )}
                </h3>
                <CommandBlock command={`docker login ${host}`} />
              </div>
              <div>
                <h3 className="mb-3 text-sm font-medium">2. Pull an image</h3>
                <CommandBlock command={`docker pull ${host}/${name}:latest`} />
              </div>
              {canWrite && (
                <>
                  <div>
                    <h3 className="mb-3 text-sm font-medium">
                      3. Tag your local image
                    </h3>
                    <CommandBlock
                      command={`docker tag my-app:latest ${host}/${name}:latest`}
                    />
                  </div>
                  <div>
                    <h3 className="mb-3 text-sm font-medium">
                      4. Push to Dockyard
                    </h3>
                    <CommandBlock
                      command={`docker push ${host}/${name}:latest`}
                    />
                  </div>
                </>
              )}
              <Button asChild variant="outline" size="sm">
                <Link href="/guide">
                  Open the full guide
                  <ArrowRight />
                </Link>
              </Button>
            </CardContent>
          </Card>
        </TabsContent>
        {canWrite && (
          <TabsContent value="settings">
            <div className="space-y-5">
              <RepositorySettings
                key={`${repository.description}:${repository.visibility}`}
                repository={repository}
              />
              <DeleteResourceDialog
                kind="image"
                name={repository.name}
                tagCount={repository.tagCount}
              />
            </div>
          </TabsContent>
        )}
      </Tabs>
      <Dialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleting(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this manifest?</DialogTitle>
            <DialogDescription>
              This deletes the manifest for{" "}
              <strong className="text-foreground">{deleting?.name}</strong>.
              Every tag pointing to the same digest will be removed. Already
              downloaded images are unaffected, and layers remain on disk until
              garbage collection.
            </DialogDescription>
          </DialogHeader>
          <code className="rounded-md border bg-background p-3 font-mono text-[11px] break-all text-muted-foreground">
            {deleting?.digest}
          </code>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDeleting(null)}
              disabled={remove.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => remove.mutate()}
              disabled={remove.isPending}
            >
              {remove.isPending ? (
                <Loader2 className="animate-spin" />
              ) : (
                <Trash2 />
              )}
              Delete manifest
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
