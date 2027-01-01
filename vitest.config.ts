import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          JWKS_URL: "https://auth.test/.well-known/jwks.json",
          JWT_ISSUER: "https://auth.test/",
          JWT_AUDIENCE: "https://api.test",
          PUSH_SECRET: "test-push-secret",
          WAKE_JWT_AUDIENCE: "test-wake",
          WAKE_JWT_SUBJECTS: "backend-waker, other-waker",
          DISPATCH_URL: "https://backend.test/internal/notifications/dispatch",
          DISPATCH_AUDIENCE: "test-dispatch",
          DISPATCH_CLIENT_ID: "worker-dispatch",
          DISPATCH_CLIENT_SECRET: "test-dispatch-secret",
        },
      },
    }),
  ],
});
