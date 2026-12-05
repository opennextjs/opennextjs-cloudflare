// Code of the app that is evaluated before `init.js`: an `unhandledrejection` listener that logs the
// reason in a template literal (which throws for a symbol) and stops the event. It is only active
// while `globalThis.__stopRejections` is set.
export const seenBeforeInit = [];

addEventListener("unhandledrejection", (event) => {
	if (!globalThis.__stopRejections) return;
	seenBeforeInit.push(`listener added before init: ${event.reason}`);
	event.stopImmediatePropagation();
});
