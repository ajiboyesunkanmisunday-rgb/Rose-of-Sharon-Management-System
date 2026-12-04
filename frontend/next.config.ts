import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Static export only for production builds; dev server must serve real UUIDs freely
  ...(process.env.NODE_ENV === "production" ? { output: "export" } : {}),
  images: {
    unoptimized: true,
  },
  trailingSlash: true,
};

export default nextConfig;
