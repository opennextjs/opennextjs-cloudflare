import { NextRequest, NextResponse, NextFetchEvent } from "next/server";
import { clerkMiddleware } from "@clerk/nextjs/server";

import { getCloudflareContext } from "@opennextjs/cloudflare";

export function middleware(request: NextRequest, event: NextFetchEvent) {
	console.log("middleware");
	// Only the encoded unreserved characters of `request.nextUrl.pathname` are decoded before routing
	// (`/%61dmin` is `/admin`), decode the other escapes before checking the pathname.
	let pathname: string;
	try {
		pathname = decodeURIComponent(request.nextUrl.pathname);
	} catch {
		return new NextResponse("Bad Request", { status: 400 });
	}
	if (pathname.startsWith("/admin")) {
		return new NextResponse("Authentication required", { status: 401 });
	}
	// For: "middleware matches encoded paths", `/encoded-m%69ddleware` is routed as `/encoded-middleware`.
	if (request.nextUrl.pathname === "/encoded-middleware") {
		return new NextResponse("Middleware matched encoded path");
	}
	if (request.nextUrl.pathname === "/about") {
		return NextResponse.redirect(new URL("/redirected", request.url));
	}
	if (request.nextUrl.pathname === "/another") {
		return NextResponse.rewrite(new URL("/rewrite", request.url));
	}
	if (request.nextUrl.pathname === "/clerk") {
		return clerkMiddleware(async () => {}, {
			publishableKey: "pk_test_ZXhhbXBsZS5hY2NvdW50cy5kZXYk",
			secretKey: "skey",
		})(request, event);
	}

	const requestHeaders = new Headers(request.headers);
	const cloudflareContext = getCloudflareContext();

	requestHeaders.set(
		"x-cloudflare-context",
		`typeof \`cloudflareContext.env\` = ${typeof cloudflareContext.env}`
	);

	return NextResponse.next({
		request: {
			headers: requestHeaders,
		},
	});
}

export const config = {
	matcher: [
		"/about/:path*",
		"/another/:path*",
		"/middleware/:path*",
		"/encoded-middleware",
		"/admin/:path*",
		"/clerk",
	],
};
