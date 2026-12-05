import type { NextConfig } from "next";

const nextConfig: NextConfig = {
	/* config options here */
	cleanDistDir: true,
	output: "standalone",
	cacheComponents: true,
	// Required in Next.js 16.5+ so on-demand dynamic Cache Components routes upgrade their
	// build-time fallback shell and revalidate after `revalidateTag`.
	partialPrefetching: true,
	typescript: {
		// Ignore type errors during build for now, we'll need to figure this out later
		ignoreBuildErrors: true,
	},
};

export default nextConfig;
