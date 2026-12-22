import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json({
		// Traced by Next.js: included in the Worker without any config.
		traced: await readFile(join(process.cwd(), "data/hello.txt"), "utf8"),
		// `.csv` files are not included automatically: listed in `cloudflare.includeFiles` (see `open-next.config.ts`).
		listed: await readFile(join(process.cwd(), "data/hello.csv"), "utf8"),
	});
}
