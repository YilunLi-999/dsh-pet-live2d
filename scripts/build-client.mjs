/**
 * Build the dsh-pet-live2d client bundles.
 *
 * Two artifacts:
 *
 *  1. lib/client.js — the DSH browser client plugin (app window). The DSH
 *     browser runtime loads client plugins as classic scripts that call
 *     `window.__ModuleLoader__.load({ id, factory })`. The factory receives
 *     the module loader's `require` and returns the plugin's export surface
 *     (`{ apply, inject }` object plugin for the vendored Cordis loader).
 *     React and friends stay external — they resolve against the shell's
 *     frozen seed table.
 *
 *  2. lib/overlay.js — the standalone desktop overlay renderer. Loaded only
 *     inside the transparent full-screen Electron overlay window via
 *     `GET /api/pets/overlay`; the DSH module loader is not involved, so
 *     React is BUNDLED in and the bundle exposes `window.dshPetOverlayBundle`.
 *
 * This script bundles both entries with esbuild (CJS/iife, platform modules
 * external or bundled as noted) and wraps the app bundle in the loader call,
 * mirroring the published tsdown format.
 */
import { build } from "esbuild";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleId = process.env.DSH_PET_BUNDLE_ID ?? "dsh-pet-live2d";
const outfile = join(root, "lib", `client${bundleId === "dsh-pet-live2d" ? "" : `-${bundleId}`}.js`);

// The seed table the web shell shares with every bundle (PLATFORM_MODULES +
// react family). Everything else must be bundled.
const externals = [
	"react",
	"react/jsx-runtime",
	"react-dom",
	"react-dom/client",
	"@deepseek-ai/cordis",
	"@deepseek-ai/dsh-client-ui-slots",
	"@deepseek-ai/dsh-client-web-react",
	"@deepseek-ai/dsh-client-ui-primitives",
	"@deepseek-ai/dsh-client-ui-attachment",
	"@deepseek-ai/dsh-client-schema-form",
];

// Node-only code paths inside browser bundles (emscripten FS, pixi node
// adapters) never execute in the page, but esbuild still has to resolve the
// bare builtins at build time — stub them out.
const NODE_BUILTIN_STUBS = new Set(["fs", "path", "os", "url", "http", "https", "net", "tls", "stream", "zlib", "crypto", "child_process", "worker_threads", "util", "events", "assert", "buffer", "string_decoder"]);
const nodeBuiltinsPlugin = {
	name: "node-builtins",
	setup(buildApi) {
		buildApi.onResolve({ filter: /^(fs|path|os|url|http|https|net|tls|stream|zlib|crypto|child_process|worker_threads|util|events|assert|buffer|string_decoder)$/ }, (args) => {
			// pixi-live2d-display calls Node's `url.resolve` — map to the real
			// node-url polyfill package (browser-safe, pure JS).
			if (args.path === "url") {
				return { path: join(root, "node_modules", "url", "url.js"), namespace: "file" };
			}
			return { path: args.path, namespace: "node-stub" };
		});
		buildApi.onLoad({ filter: /.*/, namespace: "node-stub" }, (args) => ({
			contents: `module.exports = {};`,
			loader: "js",
		}));
	},
};

// The Cubism Core UMD, when bundled as code, would execute its CJS branch
// against the factory scope and overwrite the bundle's module.exports — load
// it as TEXT instead; the client executes it in a clean scope at runtime so
// the browser-global branch runs (same as the official <script> tag).
const live2dCoreTextPlugin = {
	name: "live2dcubismcore-text",
	setup(buildApi) {
		buildApi.onLoad({ filter: /live2dcubismcore\.min\.js$/ }, (args) => ({
			contents: readFileSync(args.path, "utf8"),
			loader: "text",
		}));
	},
};

const common = {
	platform: "browser",
	target: ["es2020"],
	jsx: "automatic",
	loader: { ".js": "jsx" },
	plugins: [nodeBuiltinsPlugin, live2dCoreTextPlugin],
	sourcemap: "external",
	minify: false,
	logLevel: "info",
	write: false,
};

// --- 1. app-window plugin bundle (external react, __ModuleLoader__ wrap) ----
const result = await build({
	...common,
	entryPoints: [join(root, "src", "client", "index.js")],
	outfile: join(root, "lib", "client.raw.js"),
	bundle: true,
	format: "cjs",
	external: externals,
});

const body = result.outputFiles.find((f) => f.path.endsWith(".js"))?.text;
if (body === undefined) throw new Error("esbuild produced no client bundle output");

const wrapper = [
	"window.__ModuleLoader__.load({",
	`\tid: ${JSON.stringify(bundleId)},`,
	"\tfactory: (require) => {",
	"\t\tvar module = { exports: {} };",
	"\t\tvar exports = module.exports;",
	"\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });",
	body,
	"\t\treturn module.exports;",
	"\t}",
	"});",
	"",
].join("\n");

writeFileSync(outfile, wrapper);
const map = result.outputFiles.find((f) => f.path.endsWith(".map"));
if (map !== undefined) writeFileSync(`${outfile}.map`, map.text);
console.log(`dsh-pet client bundle written: ${outfile} (${readFileSync(outfile).length} bytes)`);

// --- 2. standalone overlay bundle (react bundled, iife global) --------------
for (const pkg of ["react", "react-dom"]) {
	const candidate = join(root, "node_modules", pkg, "package.json");
	if (!existsSync(candidate)) {
		throw new Error(
			`overlay build requires ${pkg} in ${join(root, "node_modules")} (react is bundled here, unlike the app bundle). ` +
				`Run \`npm i -D react@18 react-dom@18\` or junction the DSH shell copies into node_modules.`,
		);
	}
}

const overlayResult = await build({
	...common,
	entryPoints: [join(root, "src", "client", "overlay.js")],
	outfile: join(root, "lib", "overlay.raw.js"),
	bundle: true,
	format: "iife",
	globalName: "dshPetOverlayBundle",
	external: [],
});

const overlayBody = overlayResult.outputFiles.find((f) => f.path.endsWith(".js"))?.text;
if (overlayBody === undefined) throw new Error("esbuild produced no overlay bundle output");
const overlayOutfile = join(root, "lib", "overlay.js");
writeFileSync(overlayOutfile, overlayBody);
const overlayMap = overlayResult.outputFiles.find((f) => f.path.endsWith(".map"));
if (overlayMap !== undefined) writeFileSync(`${overlayOutfile}.map`, overlayMap.text);
console.log(`dsh-pet overlay bundle written: ${overlayOutfile} (${readFileSync(overlayOutfile).length} bytes)`);
