/**
 * Returns the code of a module throwing a `MODULE_NOT_FOUND` error, as Node.js does for a missing module.
 *
 * @param message The message of the error.
 * @returns The JS code of the module.
 */
export function getModuleNotFoundCode(message: string): string {
	return `const error = new Error(${JSON.stringify(message)}); error.code = "MODULE_NOT_FOUND"; throw error;`;
}
