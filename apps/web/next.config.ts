import type { NextConfig } from "next";

/*
 * The web app holds no secrets for the browser. Its server side knows only
 * ARENA_HTTP_URL and ARENA_OPERATOR_TOKEN (for the operator proxy routes),
 * given by the dev launcher; it never loads the arena's .env, so the
 * OpenRouter key and database credentials are not in this process at all.
 */
const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ["@arena/protocol"],
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default config;
