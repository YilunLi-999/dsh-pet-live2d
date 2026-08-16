/**
 * Deploy built artifacts into the installed dsh-pet-live2d package.
 *
 * The DSH Desktop profile mounts the plugin through the junction
 *   ~/.dsh/profiles/node_modules/dsh-pet-live2d
 *     -> ~/.dsh/packages/dsh-pet-live2d
 * whose flattened layout differs from the repo:
 *   repo lib/index.js          -> installed host.js
 *   repo lib/client.js         -> installed client.js   (bundle id dsh-pet-live2d)
 *   repo lib/overlay.js        -> installed overlay.js
 *   repo lib/overlay-preload.js -> installed overlay-preload.js
 *
 * Build first: `npm run build:client` (keep the default DSH_PET_BUNDLE_ID so
 * the bundle id matches the installed package name), then run this script and
 * reload the plugin (dev_reload_package / restart).
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const repoVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const target = process.env.DSH_PET_INSTALL_DIR ?? join(homedir(), ".dsh", "packages", "dsh-pet-live2d");

const files = [
	["lib/index.js", "host.js"],
	["lib/client.js", "client.js"],
	["lib/overlay.js", "overlay.js"],
	["lib/overlay-preload.js", "overlay-preload.js"],
];

mkdirSync(target, { recursive: true });
for (const [src, dst] of files) {
	copyFileSync(new URL(`../${src}`, import.meta.url), join(target, dst));
	console.log(`deployed ${src} -> ${join(target, dst)}`);
}

// Keep the installed package.json in sync (version marker; exports unchanged).
const manifestPath = join(target, "package.json");
try {
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (typeof manifest === "object" && manifest !== null && !Array.isArray(manifest)) {
		manifest.version = repoVersion;
		writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		console.log(`deployed package.json (version ${repoVersion})`);
	}
} catch (error) {
	console.warn(`deploy: could not update ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
}

console.log(`\ndsh-pet-live2d deployed to ${target}\nReload the plugin (dev_reload_package) or restart DSH, then refresh the app window.`);
