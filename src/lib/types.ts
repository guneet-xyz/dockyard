export type Role = "admin" | "maintainer" | "viewer"
export type SessionUser = {
  id: string
  username: string
  name: string
  role: Role
  enabled: boolean
}
export type UserInfo = SessionUser & { createdAt: string }
export type Visibility = "public" | "private"
export type KeyAction = "pull" | "push" | "delete"
export type KeyGrant = {
  type: "project" | "image"
  target: string
  actions: KeyAction[]
}
export type AccessKeyInfo = {
  id: string
  username: string
  name: string
  ownerId: string
  ownerUsername: string
  ownerEnabled: boolean
  status: "Active" | "Expired" | "Revoked" | "Owner disabled"
  grants: KeyGrant[]
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
  rotatedAt: string | null
}
export type Repository = {
  name: string
  projectName: string | null
  imageName: string
  legacy: boolean
  projectVisibility: Visibility | null
  tagCount: number
  pullCount: number
  tags: string[]
  visibility: Visibility
  description: string
  logoUrl: string | null
  updatedAt: string | null
}
export type Project = {
  name: string
  description: string
  logoUrl: string | null
  visibility: Visibility
  imageCount: number
  tagCount: number
  pullCount: number
  updatedAt: string | null
}
export type ProjectOverview = {
  projects: Project[]
  ungroupedCount: number
  registryHost: string
  defaultVisibility: Visibility
  canWrite: boolean
}
export type PopularOverview = {
  projects: Project[]
  images: Repository[]
  publicProjectCount: number
  publicImageCount: number
  publicPullCount: number
  registryHost: string
}
export type ImageTag = {
  name: string
  digest: string
  size: number
  created: string | null
  platforms: string[]
  mediaType: string
  pullCount: number
}
export type AuditEvent = {
  id: string
  actor: string
  action: string
  target: string
  createdAt: string
  extension: KeyExtension | null
}
export type KeyExtension = {
  previousExpiresAt: string | null
  expiresAt: string | null
  rotated: boolean
}
export type RegistryOverview = {
  repositories: Repository[]
  registryHost: string
  defaultVisibility: Visibility
  canWrite: boolean
}
export type LatestRelease = { version: string; url: string }
export type UpdateStatus = {
  current: string
  enabled: boolean
  latest: LatestRelease | null
  available: boolean
}
