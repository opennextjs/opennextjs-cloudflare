---
"@opennextjs/cloudflare": minor
---

feat: make the files of the application readable with `node:fs`

Reading a file of the application at runtime failed on Workers with `Error: no such file or directory, readAll '/bundle/assets/font.ttf'`. This is how the Next.js documentation loads a custom font or a local image for `ImageResponse` (`next/og`) on the Node.js runtime: `readFile(join(process.cwd(), "assets/font.ttf"))`. Next.js traces the file and OpenNext copies it next to the server function, but only the modules of the Worker exist in the workerd file system.

The files that Next.js traced as read at runtime are now added to the Worker and served by `fs.readFile`, `fs.readFileSync`, `fs.promises.readFile` and `fs.existsSync`, without any config. The named ESM imports of these functions kept by a dependency (`import { readFile } from "node:fs"`) are covered too. Only the files of the application that look like runtime assets are included: fonts, images, `.json`, `.md`, `.mdx`, `.txt` and `.html` files, up to 1 MiB per file and 5 MiB in total. The files in `node_modules`, in dot folders and in the build output are never included, nor are `package.json` and `tsconfig.json`. The build logs the list of included files with their size, and warns about the traced files that are skipped because of their size.

Two new options in `open-next.config.ts` control this:

```ts
export default {
	...defineCloudflareConfig({}),
	cloudflare: {
		// Add files that Next.js does not trace, or that are not included automatically.
		includeFiles: ["content/**/*.md"],
		// Set to `false` to not include the traced files.
		includeTracedFiles: true,
	},
};
```

The patterns of `includeFiles` are relative to the application directory. The included files count towards the size limit of the Worker.
