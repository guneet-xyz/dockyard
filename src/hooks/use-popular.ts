"use client"

import { useQuery } from "@tanstack/react-query"

import { api } from "@/lib/api-client"
import type { PopularOverview } from "@/lib/types"

export function usePopular() {
  return useQuery({
    queryKey: ["popular"],
    queryFn: () => api<PopularOverview>("/api/popular"),
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: false,
  })
}
