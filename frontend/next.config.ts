import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

const PROXY_PORT = Number(process.env.IMAGE_PROXY_PORT || 3099);

export default async function config(phase: string): Promise<NextConfig> {
  const development = phase === PHASE_DEVELOPMENT_SERVER;
  if (development) {
    const { startImageProxy } = await import("./docker/image-proxy.mjs");
    // the configuration can be read more than once; a second start finds the port taken, which is fine
    startImageProxy().on("error", () => {});
  }
  return {
    // Static export only for production builds; dev server must serve real UUIDs freely
    ...(process.env.NODE_ENV === "production" ? { output: "export" } : {}),
    images: {
      unoptimized: true,
    },
    // the picture proxy is a plain address, so the dev server must not add a trailing slash to it
    trailingSlash: true,
    ...(development
      ? {
          skipTrailingSlashRedirect: true,
          // the hosting server provides this address in production; locally it is served by docker/image-proxy.mjs
          async rewrites() {
            return [{ source: "/.netlify/functions/image-proxy", destination: `http://127.0.0.1:${PROXY_PORT}` }];
          },
        }
      : {}),
  };
}
