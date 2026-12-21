import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const dynamic = "force-dynamic";

// `data/hello.txt` is listed in `cloudflare.includeFiles` (see `open-next.config.ts`).
export async function GET() {
	const text = await readFile(join(process.cwd(), "data/hello.txt"), "utf8");
	return new Response(text);
}
