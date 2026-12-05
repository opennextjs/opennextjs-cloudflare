/**
 * Resolves reads of in-memory `Response` bodies in microtasks on workerd so Next.js fetch-cache hits
 * and buffered prerender fetches finish before a Cache Components stage drains.
 */

interface Held {
	data: string | Uint8Array<ArrayBuffer>;
	shared: boolean;
}

type ReadMethod = "arrayBuffer" | "bytes" | "text" | "json" | "blob";

const READ_METHODS: ReadMethod[] = ["arrayBuffer", "bytes", "text", "json", "blob"];

function ownerOf(object: object, key: PropertyKey): object | undefined {
	for (let current: object | null = object; current !== null; current = Object.getPrototypeOf(current)) {
		if (Object.hasOwn(current, key)) return current;
	}
	return undefined;
}

function asArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	if (bytes.buffer instanceof ArrayBuffer) {
		return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}
	return bytes.slice();
}

function replace(owner: object, key: PropertyKey, change: PropertyDescriptor): void {
	Object.defineProperty(owner, key, { ...Object.getOwnPropertyDescriptor(owner, key), ...change });
}

// Install after `installEventLoop`, which captures `Response` for runtime turns.
export function installInMemoryBodies(): void {
	const NativeResponse = globalThis.Response;
	const NativeBlob = Blob;
	const prototype: object = NativeResponse.prototype;
	const bodyPrototype = ownerOf(prototype, "arrayBuffer") as
		| Record<ReadMethod, () => Promise<unknown>>
		| undefined;
	const bodyOwner = ownerOf(prototype, "body");
	const getBody = bodyOwner && Object.getOwnPropertyDescriptor(bodyOwner, "body")?.get;
	const bodyUsedOwner = ownerOf(prototype, "bodyUsed");
	const getBodyUsed = bodyUsedOwner && Object.getOwnPropertyDescriptor(bodyUsedOwner, "bodyUsed")?.get;
	if (!bodyPrototype || !bodyOwner || !getBody || !getBodyUsed) return;
	const nativeBody: (this: unknown) => unknown = getBody;
	const nativeBodyUsed: (this: unknown) => unknown = getBodyUsed;
	const nativeArrayBuffer = bodyPrototype.arrayBuffer;
	const nativeClone = NativeResponse.prototype.clone;
	const streamProto = ReadableStream.prototype;
	const nativeTee = streamProto.tee;
	const promiseThen = Promise.prototype.then;
	const jsonParse = JSON.parse;
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const noop = () => {};
	const arrayBufferDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")?.get;
	const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
	const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)?.get;
	const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer")?.get;
	const typedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, "byteOffset")?.get;
	const typedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength")?.get;
	const dataViewBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, "buffer")?.get;
	const dataViewByteOffset = Object.getOwnPropertyDescriptor(DataView.prototype, "byteOffset")?.get;
	const dataViewByteLength = Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")?.get;
	const uint8Slice = Uint8Array.prototype.slice;

	const held = new WeakMap<object, Held>();
	const owners = new WeakMap<object, object>();
	const branches = new WeakMap<object, Held>();

	function invalidateStream(stream: object): void {
		branches.delete(stream);
		const owner = owners.get(stream);
		if (owner !== undefined) {
			owners.delete(stream);
			held.delete(owner);
		}
	}

	function arrayBufferDetachedState(value: unknown): boolean | undefined {
		if (value instanceof ArrayBuffer) return Boolean(arrayBufferDetached?.call(value));
		if (typeof value !== "object" || value === null || arrayBufferDetached === undefined) return undefined;
		if (Object.getPrototypeOf(value) !== null) return undefined;
		try {
			return Boolean(arrayBufferDetached.call(value));
		} catch {
			return undefined;
		}
	}

	function heldOf(source: unknown): Held | undefined {
		if (source == null) return undefined;
		if (typeof source === "string") return { data: source, shared: false };
		const detached = arrayBufferDetachedState(source);
		if (detached !== undefined) {
			return detached
				? undefined
				: { data: Reflect.apply(uint8Slice, new Uint8Array(source as ArrayBuffer), []), shared: false };
		}
		if (ArrayBuffer.isView(source)) {
			// Use the %TypedArray% internal slot rather than `instanceof DataView` for null-prototype views.
			const isTypedArray = typedArrayTag
				? typedArrayTag.call(source) !== undefined
				: !(source instanceof DataView);
			const getBuffer = isTypedArray ? typedArrayBuffer : dataViewBuffer;
			const getOffset = isTypedArray ? typedArrayByteOffset : dataViewByteOffset;
			const getLength = isTypedArray ? typedArrayByteLength : dataViewByteLength;
			const buffer = (getBuffer ? getBuffer.call(source) : source.buffer) as ArrayBufferLike;
			if (arrayBufferDetachedState(buffer) === true) return undefined;
			try {
				const byteOffset = (getOffset ? getOffset.call(source) : source.byteOffset) as number;
				const byteLength = (getLength ? getLength.call(source) : source.byteLength) as number;
				return {
					data: Reflect.apply(uint8Slice, new Uint8Array(buffer, byteOffset, byteLength), []),
					shared: false,
				};
			} catch {
				// Out-of-bounds views on resized buffers throw from byteOffset/byteLength; fall back to native.
				return undefined;
			}
		}
		if (source instanceof ReadableStream) {
			const owner = owners.get(source);
			const entry = branches.get(source) ?? (owner === undefined ? undefined : held.get(owner));
			if (entry !== undefined) entry.shared = true;
			return entry;
		}
		return undefined;
	}

	const Response = new Proxy(NativeResponse, {
		construct(target, args: unknown[], newTarget) {
			const response: object = Reflect.construct(target, args, newTarget);
			const entry = heldOf(args[0]);
			if (entry !== undefined) held.set(response, entry);
			return response;
		},
	});

	function take(response: Response, method: ReadMethod): Held | undefined {
		const entry = held.get(response);
		if (entry === undefined) return undefined;
		if (nativeBodyUsed.call(response) || (nativeBody.call(response) as ReadableStream | null)?.locked) {
			held.delete(response);
			return undefined;
		}
		// Fall back to workerd for lone surrogates and mixed-case Blob content types.
		if (typeof entry.data === "string" && !entry.data.isWellFormed()) return undefined;
		if (method === "blob") {
			const type = response.headers.get("content-type");
			if (type !== null && type !== type.toLowerCase()) return undefined;
		}
		held.delete(response);
		// Consume the native body so `bodyUsed` and stream lock state stay consistent.
		Reflect.apply(promiseThen, nativeArrayBuffer.call(response), [undefined, noop]);
		return entry;
	}

	function bytesOf(entry: Held): Uint8Array<ArrayBuffer> {
		if (typeof entry.data === "string") return asArrayBufferBytes(encoder.encode(entry.data));
		return entry.shared ? entry.data.slice() : entry.data;
	}

	function textOf(entry: Held): string {
		if (typeof entry.data !== "string") return decoder.decode(entry.data);
		return entry.data.charCodeAt(0) === 0xfeff ? entry.data.slice(1) : entry.data;
	}

	async function blobOf(response: Response, entry: Held): Promise<Blob> {
		const type = response.headers.get("content-type");
		if (type === null) return new NativeBlob([bytesOf(entry)]);
		const { type: serialized } = await new NativeResponse(null, { headers: { "content-type": type } }).blob();
		return new NativeBlob([bytesOf(entry)], { type: serialized });
	}

	const reads: Record<ReadMethod, (response: Response, entry: Held) => unknown> = {
		arrayBuffer: (_, entry) => {
			const bytes = bytesOf(entry);
			return bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
		},
		bytes: (_, entry) => bytesOf(entry),
		text: (_, entry) => textOf(entry),
		json: (_, entry) => jsonParse(textOf(entry)),
		blob: blobOf,
	};

	for (const method of READ_METHODS) {
		const nativeRead = bodyPrototype[method];
		const readEntry = reads[method];
		const read = {
			[method](this: Response) {
				const entry = take(this, method);
				if (entry === undefined) return nativeRead.call(this);
				return new Promise((resolve) => resolve(readEntry(this, entry)));
			},
		}[method];
		replace(bodyPrototype, method, { value: read });
	}

	replace(bodyOwner, "body", {
		get(this: object) {
			const body = nativeBody.call(this);
			if (typeof body === "object" && body !== null && held.has(this)) owners.set(body, this);
			return body;
		},
	});

	replace(NativeResponse.prototype, "clone", {
		value: function clone(this: Response) {
			const copy = nativeClone.call(this);
			const entry = held.get(this);
			if (entry !== undefined) {
				entry.shared = true;
				held.set(copy, entry);
			}
			return copy;
		},
	});

	replace(streamProto, "tee", {
		value: function tee(this: ReadableStream) {
			const owner = owners.get(this);
			const entry = !this.locked
				? (branches.get(this) ??
					(owner !== undefined && !nativeBodyUsed.call(owner) ? held.get(owner) : undefined))
				: undefined;
			const result = nativeTee.call(this);
			invalidateStream(this);
			if (entry !== undefined) {
				entry.shared = true;
				for (const branch of result) branches.set(branch, entry);
			}
			return result;
		},
	});

	const streamTouchMethods: PropertyKey[] = [
		"getReader",
		"cancel",
		"pipeTo",
		"pipeThrough",
		"values",
		Symbol.asyncIterator,
	];
	for (const key of streamTouchMethods) {
		const methodOwner = ownerOf(streamProto, key);
		if (!methodOwner) continue;
		const nativeMethod = (methodOwner as Record<PropertyKey, unknown>)[key];
		if (typeof nativeMethod !== "function") continue;
		replace(methodOwner, key, {
			value: function (this: ReadableStream, ...args: unknown[]) {
				invalidateStream(this);
				return Reflect.apply(nativeMethod, this, args);
			},
		});
	}

	replace(NativeResponse.prototype, "constructor", { value: Response });
	Object.defineProperty(globalThis, "Response", { value: Response, writable: true, configurable: true });
}
