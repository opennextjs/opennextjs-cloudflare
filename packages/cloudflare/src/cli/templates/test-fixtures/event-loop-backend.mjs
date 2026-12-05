// The external world, reached through a service binding.
export default {
	fetch() {
		return Response.json({ nonce: crypto.randomUUID() });
	},
};
