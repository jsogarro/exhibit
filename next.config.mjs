const STATIC_SECURITY_HEADERS = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Content-Security-Policy", value: "default-src 'self'; frame-ancestors 'none'" },
]

/** @type {import("next").NextConfig} */
const config = {
  serverExternalPackages: ["better-sqlite3", "sqlite-vec", "sharp"],
  experimental: {
    authInterrupts: true,
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: STATIC_SECURITY_HEADERS,
      },
    ]
  },
}

export default config
