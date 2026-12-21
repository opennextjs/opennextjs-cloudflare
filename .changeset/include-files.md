---
"@opennextjs/cloudflare": minor
---

feat: add `cloudflare.includeFiles` to read files of the application with `node:fs`

Reading a file of the application at runtime failed on Workers with `Error: no such file or directory, readAll '/bundle/assets/font.ttf'`. This is how the Next.js documentation loads a custom font or a local image for `ImageResponse` (`next/og`) on the Node.js runtime: `readFile(join(process.cwd(), "assets/font.ttf"))`. Next.js traces the file and OpenNext copies it next to the server function, but only the modules of the Worker exist in the workerd file system.

The files matching the glob patterns of `cloudflare.includeFiles` in `open-next.config.ts` are now added to the Worker and served by `fs.readFile`, `fs.readFileSync`, `fs.promises.readFile` and `fs.existsSync`:

```ts
export default {
	...defineCloudflareConfig({}),
	cloudflare: { includeFiles: ["assets/*.ttf"] },
};
```

The patterns are relative to the application directory. The included files count towards the size limit of the Worker.
