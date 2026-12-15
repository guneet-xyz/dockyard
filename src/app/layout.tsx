import type { Metadata, Viewport } from "next"

import { AppShell } from "@/components/app-shell"
import { Providers } from "@/components/providers"

import "./globals.css"

export const metadata: Metadata = {
  title: {
    default: "Dockyard · Container registry",
    template: "%s · Dockyard",
  },
  description:
    "A beautiful, self-hosted container registry. Your images. Your infrastructure.",
  manifest: "/site.webmanifest",
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/favicon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon-16.png", sizes: "16x16", type: "image/png" },
    ],
    apple: [
      { url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    ],
  },
}

export const viewport: Viewport = {
  themeColor: "#0e1319",
  colorScheme: "dark",
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" className="dark">
      <body>
        <Providers>
          <AppShell>{children}</AppShell>
        </Providers>
      </body>
    </html>
  )
}
