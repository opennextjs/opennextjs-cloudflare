import openNextWorker from "./.open-next/worker.js";

export * from "./.open-next/worker.js";

export default {
	fetch(request, env, ctx) {
		if (request.url === "https://uncached-io.invalid/") {
			return new Response(crypto.randomUUID().replaceAll("-", ""));
		}

		return openNextWorker.fetch(request, env, ctx);
	},
};
