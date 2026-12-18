import { headers } from "next/headers";

// A page rendered at request time whose `<head>` is larger than the stream buffer.
// See https://github.com/opennextjs/opennextjs-cloudflare/issues/1344
const largeCss = Array.from(
	{ length: 6000 },
	(_, i) => `.large-head-${i}{color:#${(i % 4096).toString(16).padStart(3, "0")}}`
).join("\n");

export default async function Page() {
	const h = await headers();
	return (
		<>
			<style href="large-head" precedence="default">
				{largeCss}
			</style>
			<p>Rendered for {h.get("user-agent")}</p>
		</>
	);
}
