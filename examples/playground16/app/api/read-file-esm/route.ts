import { join } from "node:path";

// @ts-expect-error - no types
import { read } from "fs-reader";

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(await read(join(process.cwd(), "data/hello.csv")));
}
