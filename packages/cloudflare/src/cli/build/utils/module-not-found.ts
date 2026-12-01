/**
 * Returns the code of a module that throws a `MODULE_NOT_FOUND` error when evaluated.
 *
 * Callers falling back when a module is not installed check the error code,
 * i.e. Next.js `ReactDOMServerPages` or `ssh2` with its optional native addons.
 *
 * @param message The message of the error.
 * @returns The JS code of the module.
 */
export function getModuleNotFoundCode(message: string): string {
	return `const error = new Error(${JSON.stringify(message)}); error.code = "MODULE_NOT_FOUND"; throw error;`;
}
