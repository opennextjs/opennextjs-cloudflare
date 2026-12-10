import { cacheLife, cacheTag } from "next/cache";

export async function FullyCachedComponent() {
	"use cache";
	return (
		<div>
			<p data-testid="fully-cached">{Date.now()}</p>
		</div>
	);
}

export async function FullyCachedComponentWithTag() {
	"use cache";
	cacheTag("fullyTagged");
	return (
		<div>
			<p data-testid="fully-cached-with-tag">{Date.now()}</p>
		</div>
	);
}

export async function ISRComponent() {
	"use cache";
	cacheLife({
		// AWS uses `stale: 300` to keep the entry in the static shell. On Workers, the background
		// revalidation of that shell times out and the page stays STALE.
		// See https://github.com/opennextjs/opennextjs-cloudflare/pull/1318.
		stale: 1,
		revalidate: 5,
	});
	return (
		<div>
			<p data-testid="isr">{Date.now()}</p>
		</div>
	);
}

export async function TaggedByIdComponent({ id }: { id: string }) {
	"use cache";
	cacheTag(`prerendered-${id}`);
	return (
		<div>
			<p data-testid="prerendered-value">{Date.now()}</p>
		</div>
	);
}
