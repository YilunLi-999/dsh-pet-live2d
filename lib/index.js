/**
 * dsh-pet-live2d host plugin.
 *
 * Serves the pet catalog and sprite bytes to the DSH web GUI over the
 * harness webserver (`webServer` service, exact/prefix route registry):
 *
 *   GET /api/pets                      -> [{ id, displayName, description, spritesheetPath }]
 *   GET /api/pets/<id>/spritesheet     -> raw sprite atlas bytes (webp/png/gif)
 *   GET /api/pets/<id>/assets/<file>   -> Live2D model files (path-traversal guarded)
 *   GET /api/pets/state                -> session-mood bridge { state, toolName, petId, overlayAlive }
 *   POST /api/pets/state               -> update the bridge (app window reports mood)
 *   GET /api/pets/overlay              -> the desktop overlay HTML page
 *   GET /api/pets/overlay.js           -> the standalone overlay bundle
 *   POST /api/pets/echo                -> diagnostics channel (~/.dsh/pets-echo.log)
 *
 * The catalog mirrors the Codex layout convention, rooted at the DSH home
 * pets directory instead of `${CODEX_HOME}/pets`:
 *
 *   <petsRoot>/<pet-id>/
 *     pet.json          # { id?, displayName?, description?, spritesheetPath? } — all optional
 *     spritesheet.webp  # 1536x1872 atlas, 8 cols x 9 rows of 192x208 cells (.png/.gif also accepted)
 *
 * `petsRoot` resolution: `$DSH_PET_ROOT` when set, otherwise `$DSH_HOME/pets`
 * (falling back to `~/.dsh/pets`). The directory is scanned per request, so
 * a newly hatched pet appears on the next list fetch without any reload.
 *
 * DESKTOP MODE (DSH Desktop): the harness runs inside the Electron main
 * process. When that is the case the host additionally owns a transparent,
 * frameless, always-on-top overlay BrowserWindow covering every display; the
 * pet renders inside it (overlay.js) so dragging spans the whole screen. The
 * overlay window is OS-level click-through except over the pet itself (the
 * renderer toggles it over the preload bridge). The sandboxed app window
 * cannot create windows, so the mood bridge (/api/pets/state) carries the
 * session state from the app-window client half to the overlay.
 *
 * PET ON/OFF: a host-owned `enabled` flag (persisted to `~/.dsh/dsh-pet-state.json`)
 * rides the same /api/pets/state bridge. Right-clicking the pet turns it off;
 * a tray menu item (registered via ctx.desktopRuntime when running inside
 * DSH Desktop) toggles it back on/off. Renderers hide the pet while disabled.
 *
 * @module dsh-pet-live2d
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const name = "dsh-pet-live2d";
export const inject = ["webServer"];

const MIME = {
	".webp": "image/webp",
	".png": "image/png",
	".gif": "image/gif",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".json": "application/json",
	".js": "text/javascript",
	".moc3": "application/octet-stream",
	".bin": "application/octet-stream",
	".lpk": "application/octet-stream",
};
const SPRITE_FALLBACKS = ["spritesheet.webp", "spritesheet.png", "spritesheet.gif"];
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const STATE_WHITELIST = new Set(["idle", "review", "running", "waiting", "failed", "waving", "jumping"]);

/** Default pets root: `$DSH_PET_ROOT` > `$DSH_HOME/pets` > `~/.dsh/pets`. */
function defaultPetsRoot() {
	const override = process.env.DSH_PET_ROOT;
	if (override !== void 0 && override.trim().length > 0) return resolve(override);
	const home = process.env.DSH_HOME;
	return join(home !== void 0 && home.trim().length > 0 ? home : join(homedir(), ".dsh"), "pets");
}

/** Read one pet folder's manifest defensively; folder name is the identity. */
function readPet(root, folder) {
	const dir = join(root, folder);
	const manifestPath = join(dir, "pet.json");
	let manifest = {};
	if (existsSync(manifestPath)) {
		try {
			manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) manifest = {};
		} catch {
			// Malformed manifest: fall through to defaults.
		}
	}
	const field = (key, fallback) => {
		const value = manifest[key];
		return typeof value === "string" && value.length > 0 ? value : fallback;
	};
	let spritesheetPath = field("spritesheetPath", "");
	if (spritesheetPath.length === 0) {
		spritesheetPath = SPRITE_FALLBACKS.find((candidate) => existsSync(join(dir, candidate))) ?? "";
	} else {
		const dirResolved = resolve(dir);
		const resolved = resolve(dir, spritesheetPath);
		if (resolved !== dirResolved && !resolved.startsWith(dirResolved + sep)) spritesheetPath = "";
	}
	const kind = field("kind", "sprite");
	let model = "";
	if (kind === "live2d") {
		model = field("model", "");
		if (model.length > 0) {
			const dirResolved = resolve(dir);
			const resolved = resolve(dir, model);
			if (resolved !== dirResolved && !resolved.startsWith(dirResolved + sep)) model = "";
		}
	}
	return {
		id: folder,
		displayName: field("displayName", folder),
		description: field("description", ""),
		kind,
		model,
		spritesheetPath,
	};
}

/** Scan the pets root; missing root is a valid empty catalog. */
function listPets(root) {
	let entries;
	try {
		entries = readdirSync(root);
	} catch {
		return [];
	}
	const pets = [];
	for (const folder of entries) {
		if (!SAFE_ID.test(folder)) continue;
		const dir = join(root, folder);
		try {
			if (!statSync(dir).isDirectory()) continue;
		} catch {
			continue;
		}
		const pet = readPet(root, folder);
		const adoptable = pet.kind === "live2d" ? pet.model.length > 0 : pet.spritesheetPath.length > 0;
		if (!adoptable) continue; // manifest without a renderable asset is not adoptable
		pets.push(pet);
	}
	pets.sort((a, b) => a.id.localeCompare(b.id));
	return pets;
}

// ---------------------------------------------------------------------------
// Desktop overlay window (Electron main process only)
// ---------------------------------------------------------------------------

/**
 * Read the overlay bundle from disk on every request so bundle updates apply
 * without reloading the host plugin (the window is reloaded, the file is
 * re-read). Caching bytes at module load made iteration require restarts.
 */
function overlayBundleBytes() {
	try {
		return readFileSync(new URL("./overlay.js", import.meta.url));
	} catch {
		return null;
	}
}

/** Standalone page for the overlay window. Same origin as the app window. */
const OVERLAY_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>dsh-pet overlay</title>
<style>
  html, body { width: 100%; height: 100%; margin: 0; padding: 0; overflow: hidden; background: transparent; }
  #dsh-pet-root { position: fixed; inset: 0; }
</style>
</head>
<body>
<div id="dsh-pet-root"></div>
<script src="/api/pets/overlay.js"></script>
<script>
  try {
    window.dshPetOverlayBundle.mount(document.getElementById("dsh-pet-root"));
  } catch (error) {
    console.error("dsh-pet overlay mount failed:", error);
  }
</script>
</body>
</html>
`;

/** Bounding box covering every display (device-independent pixels). */
function unionDisplayBounds(screen) {
	const displays = screen.getAllDisplays();
	if (displays.length === 0) return { x: 0, y: 0, width: 1280, height: 800 };
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const display of displays) {
		const bounds = display.bounds;
		minX = Math.min(minX, bounds.x);
		minY = Math.min(minY, bounds.y);
		maxX = Math.max(maxX, bounds.x + bounds.width);
		maxY = Math.max(maxY, bounds.y + bounds.height);
	}
	return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Session-mood bridge shared between the app window and the overlay window. */
function petStateFile() {
	const home = process.env.DSH_HOME;
	return join(home !== void 0 && home.trim().length > 0 ? home : join(homedir(), ".dsh"), "dsh-pet-state.json");
}

/**
 * Pet window on/off flag + window position, persisted together.
 * x/y are the overlay WINDOW position (the pet sits at +OVERLAY_PAD inside).
 */
function loadPetState() {
	try {
		const raw = JSON.parse(readFileSync(petStateFile(), "utf8"));
		if (raw !== null && typeof raw === "object") {
			const state = {};
			if (typeof raw.enabled === "boolean") state.enabled = raw.enabled;
			if (typeof raw.x === "number" && Number.isFinite(raw.x) && typeof raw.y === "number" && Number.isFinite(raw.y)) {
				state.x = raw.x;
				state.y = raw.y;
			}
			return state;
		}
	} catch {
		/* absent or malformed state file */
	}
	return {};
}

const petState = loadPetState();
let petEnabled = petState.enabled ?? true;
let petWindowX = petState.x;
let petWindowY = petState.y;

function persistPetState() {
	try {
		const out = { enabled: petEnabled };
		if (typeof petWindowX === "number" && typeof petWindowY === "number") {
			out.x = Math.round(petWindowX);
			out.y = Math.round(petWindowY);
		}
		writeFileSync(petStateFile(), `${JSON.stringify(out, null, 2)}\n`, "utf8");
	} catch {
		/* persistence is best-effort */
	}
}

/** Rebuild the tray menu so a label that changed stays in sync. */
let trayRefresh = null;

/** Reference to the overlay window for hide/show on toggle (set by DesktopOverlay). */
let overlayWindowRef = null;

/**
 * Flip the host-owned pet on/off flag and notify the tray + renderers.
 * While disabled the overlay window is hidden entirely.
 */
function setPetEnabled(value) {
	const enabled = Boolean(value);
	if (petEnabled === enabled) return;
	petEnabled = enabled;
	bridgeState = { ...bridgeState, enabled };
	persistPetState();
	try {
		if (overlayWindowRef !== null && !overlayWindowRef.isDestroyed()) {
			if (enabled) overlayWindowRef.show();
			else overlayWindowRef.hide();
		}
	} catch {
		/* best-effort */
	}
	trayRefresh?.();
}

const bridgeDefaults = () => ({ state: "idle", toolName: null, petId: null, time: 0, overlayAlive: false, enabled: petEnabled });
let bridgeState = bridgeDefaults();

/**
 * Padding between the overlay window edge and the pet sprite (covers the
 * sprite jump lift). The pet renders at (OVERLAY_PAD, OVERLAY_PAD) inside the
 * window; the window follows the pet 1:1 while dragging. Mirrored in the
 * client (src/client/pet.js).
 */
const OVERLAY_PAD = 48;

/** Default overlay window size before the page reports the pet's dims. */
const DEFAULT_OVERLAY_W = 340;
const DEFAULT_OVERLAY_H = 440;

function clampNumber(value, min, max) {
	return Math.min(Math.max(value, min), max);
}

/**
 * Owns the small transparent always-on-top pet window used in DSH Desktop.
 *
 * The window is sized to the pet plus padding and follows the pet while
 * dragging — everything outside the window is naturally click-through, so no
 * OS-level `setIgnoreMouseEvents` toggling is needed (unlike a full-screen
 * overlay, which depended on fragile forwarded mouse events).
 *
 * The renderer drives the window over the preload bridge:
 *   sync  -> { x, y, pad }   current pet top-left on screen
 *   move  -> clamp + setBounds + reply { x, y } (clamped pet position)
 *   resize-> size the window to the pet's dims + padding
 *
 * No-ops gracefully when the harness is not running inside Electron main
 * (plain `dsh web` / browser mode), so the in-window pet keeps working.
 */
class DesktopOverlay {
	constructor({ logger, origin }) {
		this.logger = logger;
		this.origin = origin;
		this.electron = null;
		this.window = null;
		this.cleanup = null;
		this.disposed = false;
	}

	/** Whether a usable overlay window is currently mounted. */
	get alive() {
		return this.window !== null && !this.window.isDestroyed();
	}

	async mount() {
		const version = process.versions?.electron;
		if (typeof version !== "string" || version.length === 0) return; // plain Node harness
		if (process.platform !== "win32" && process.platform !== "darwin") return; // overlay unsupported here
		let electron;
		try {
			electron = await import("electron");
		} catch {
			return;
		}
		if (this.disposed) return;
		if (typeof electron?.BrowserWindow !== "function" || electron?.screen === undefined || electron?.ipcMain === undefined) return;
		this.electron = electron;
		try {
			this.createWindow(electron);
		} catch (error) {
			this.electron = null;
			this.window = null;
			this.logger?.warn?.(`dsh-pet: desktop overlay unavailable — falling back to in-window pet: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** Clamp the overlay WINDOW bounds into the union of all displays. */
	clampWindowBounds(screen, x, y, width, height) {
		const union = unionDisplayBounds(screen);
		const maxX = union.x + union.width - width;
		const maxY = union.y + union.height - height;
		return {
			x: maxX >= union.x ? clampNumber(x, union.x, maxX) : union.x,
			y: maxY >= union.y ? clampNumber(y, union.y, maxY) : union.y,
		};
	}

	createWindow(electron) {
		const { BrowserWindow, ipcMain, screen } = electron;
		const union = unionDisplayBounds(screen);
		const defaultX = union.x + union.width - DEFAULT_OVERLAY_W - 16;
		const defaultY = union.y + union.height - DEFAULT_OVERLAY_H - 16;
		const initial = this.clampWindowBounds(
			screen,
			typeof petWindowX === "number" ? petWindowX : defaultX,
			typeof petWindowY === "number" ? petWindowY : defaultY,
			DEFAULT_OVERLAY_W,
			DEFAULT_OVERLAY_H,
		);
		const win = new BrowserWindow({
			x: initial.x,
			y: initial.y,
			width: DEFAULT_OVERLAY_W,
			height: DEFAULT_OVERLAY_H,
			show: false,
			frame: false,
			transparent: true,
			backgroundColor: "#00000000",
			hasShadow: false,
			roundedCorners: false,
			resizable: false,
			movable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			skipTaskbar: true,
			focusable: false,
			alwaysOnTop: true,
			acceptFirstMouse: true,
			webPreferences: {
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
				preload: fileURLToPath(new URL("./overlay-preload.js", import.meta.url)),
			},
		});
		this.window = win;
		overlayWindowRef = win;
		if (this.disposed) {
			// The plugin was disposed while the async electron import was in
			// flight — never leave a leaked window behind.
			win.destroy();
			this.window = null;
			if (overlayWindowRef === win) overlayWindowRef = null;
			return;
		}
		bridgeState = { ...bridgeDefaults(), overlayAlive: true };

		try {
			win.setAlwaysOnTop(true, "screen-saver");
		} catch {
			try {
				win.setAlwaysOnTop(true);
			} catch {
				/* best-effort */
			}
		}

		const setAlive = (alive) => {
			bridgeState = { ...bridgeState, overlayAlive: alive };
		};
		const onClosed = () => {
			setAlive(false);
			if (this.window === win) this.window = null;
			if (overlayWindowRef === win) overlayWindowRef = null;
		};
		win.on("closed", onClosed);

		// Renderer -> window bridge (preload). Only the overlay window's own
		// webContents may drive its window.
		const onIpc = async (event, payload) => {
			if (event.sender !== win.webContents) return null;
			try {
				if (payload === null || typeof payload !== "object") return null;
				if (payload.type === "sync") {
					const b = win.getBounds();
					return { x: b.x + OVERLAY_PAD, y: b.y + OVERLAY_PAD, pad: OVERLAY_PAD };
				}
				if (payload.type === "move") {
					if (typeof payload.x !== "number" || typeof payload.y !== "number") return null;
					const b = win.getBounds();
					const next = this.clampWindowBounds(screen, payload.x - OVERLAY_PAD, payload.y - OVERLAY_PAD, b.width, b.height);
					petWindowX = next.x;
					petWindowY = next.y;
					persistPetState();
					win.setBounds({ x: next.x, y: next.y, width: b.width, height: b.height });
					return { x: next.x + OVERLAY_PAD, y: next.y + OVERLAY_PAD };
				}
				if (payload.type === "resize") {
					const width = clampNumber(Math.round(payload.width), 80, 1200);
					const height = clampNumber(Math.round(payload.height), 80, 1200);
					const b = win.getBounds();
					const next = this.clampWindowBounds(screen, b.x, b.y, width, height);
					win.setBounds({ x: next.x, y: next.y, width, height });
					return { width, height };
				}
			} catch {
				/* best-effort */
			}
			return null;
		};
		ipcMain.handle("dsh-pet:overlay", onIpc);

		// Re-clamp into the display union on topology changes.
		const resync = () => {
			if (this.window !== win || win.isDestroyed()) return;
			try {
				const b = win.getBounds();
				const next = this.clampWindowBounds(screen, b.x, b.y, b.width, b.height);
				if (next.x !== b.x || next.y !== b.y) win.setBounds({ ...b, ...next });
			} catch {
				/* best-effort */
			}
		};
		screen.on("display-added", resync);
		screen.on("display-removed", resync);
		screen.on("display-metrics-changed", resync);

		const showOnLoad = () => {
			if (win.isDestroyed()) return;
			setAlive(true);
			if (petEnabled && !win.isVisible()) win.show();
		};
		const failLoad = () => setAlive(false);
		win.webContents.on("did-finish-load", showOnLoad);
		win.webContents.on("did-fail-load", failLoad);

		win.loadURL(`${this.origin}/api/pets/overlay`).catch(() => setAlive(false));

		this.cleanup = () => {
			if (this.disposed) return;
			this.disposed = true;
			ipcMain.removeHandler("dsh-pet:overlay");
			screen.removeListener("display-added", resync);
			screen.removeListener("display-removed", resync);
			screen.removeListener("display-metrics-changed", resync);
			win.removeListener("closed", onClosed);
			win.webContents.removeListener("did-finish-load", showOnLoad);
			win.webContents.removeListener("did-fail-load", failLoad);
			setAlive(false);
			if (!win.isDestroyed()) win.destroy();
			if (this.window === win) this.window = null;
			if (overlayWindowRef === win) overlayWindowRef = null;
		};
	}

	dispose() {
		const cleanup = this.cleanup;
		this.cleanup = null;
		if (cleanup !== undefined) cleanup();
		this.disposed = true;
	}
}

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

/** Answer all `/api/pets*` routes. */
function routeHandler(root, overlay) {
	const prefix = "/api/pets";
	const echoPath = join(homedir(), ".dsh", "pets-echo.log");
	const readBody = (req) =>
		new Promise((resolveBody) => {
			const chunks = [];
			req.on("data", (chunk) => chunks.push(chunk));
			req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
		});
	const json = (res, status, value) => {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache" });
		res.end(JSON.stringify(value));
	};
	return (req, res) => {
		const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
		if (pathname === `${prefix}/echo` && req.method === "POST") {
			readBody(req).then((body) => {
				try {
					appendFileSync(echoPath, `${new Date().toISOString()} ${body}\n`);
				} catch {
					/* diagnostics are best-effort */
				}
				json(res, 200, {});
			});
			return;
		}
		if (pathname === `${prefix}/state` && req.method === "POST") {
			readBody(req).then((body) => {
				try {
					const parsed = JSON.parse(body);
					if (parsed !== null && typeof parsed === "object") {
						if (typeof parsed.state === "string" && STATE_WHITELIST.has(parsed.state)) {
							bridgeState = {
								...bridgeState,
								state: parsed.state,
								toolName: typeof parsed.toolName === "string" ? parsed.toolName : null,
								petId: typeof parsed.petId === "string" ? parsed.petId : null,
								time: Date.now(),
							};
						}
						if (typeof parsed.enabled === "boolean") setPetEnabled(parsed.enabled);
					}
				} catch {
					/* malformed report: ignore */
				}
				json(res, 200, {});
			});
			return;
		}
		if (pathname === `${prefix}/state` && req.method === "GET") {
			json(res, 200, { ...bridgeState, overlayAlive: overlay.alive });
			return;
		}
		if (pathname === `${prefix}/overlay` && (req.method === "GET" || req.method === "HEAD")) {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
			res.end(OVERLAY_HTML);
			return;
		}
		if (pathname === `${prefix}/overlay.js` && (req.method === "GET" || req.method === "HEAD")) {
			const bytes = overlayBundleBytes();
			if (bytes === null) {
				res.writeHead(404);
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" });
			res.end(bytes);
			return;
		}
		if (pathname === prefix) {
			json(res, 200, listPets(root));
			return;
		}
		// Live2D model assets: any file under the pet folder (model3.json,
		// .moc3, textures, physics...) with path-traversal protection.
		const assetMatch = /^\/api\/pets\/([^/]+)\/assets\/(.+)$/.exec(pathname);
		if (assetMatch !== null) {
			const id = assetMatch[1];
			if (!SAFE_ID.test(id)) {
				res.writeHead(404);
				res.end();
				return;
			}
			const petDir = resolve(root, id);
			const file = resolve(petDir, assetMatch[2]);
			if (file !== petDir && !file.startsWith(petDir + sep)) {
				res.writeHead(403);
				res.end();
				return;
			}
			try {
				const body = readFileSync(file);
				const ext = basename(file).slice(basename(file).lastIndexOf(".")).toLowerCase();
				res.writeHead(200, {
					"content-type": MIME[ext] ?? "application/octet-stream",
					"cache-control": "no-cache",
				});
				res.end(body);
			} catch {
				res.writeHead(404);
				res.end();
			}
			return;
		}
		const match = /^\/api\/pets\/([^/]+)\/spritesheet$/.exec(pathname);
		if (match === null) {
			res.writeHead(404);
			res.end();
			return;
		}
		const id = match[1];
		if (!SAFE_ID.test(id)) {
			res.writeHead(404);
			res.end();
			return;
		}
		const pet = readPet(root, id);
		if (pet.spritesheetPath.length === 0) {
			res.writeHead(404);
			res.end();
			return;
		}
		const file = join(root, id, pet.spritesheetPath);
		try {
			const body = readFileSync(file);
			const ext = MIME[basename(file).slice(basename(file).lastIndexOf(".")).toLowerCase()];
			res.writeHead(200, {
				"content-type": ext ?? "application/octet-stream",
				"cache-control": "no-cache",
			});
			res.end(body);
		} catch {
			res.writeHead(404);
			res.end();
		}
	};
}

export function apply(ctx) {
	const root = defaultPetsRoot();
	const overlay = new DesktopOverlay({
		logger: ctx.logger,
		origin: `http://${ctx.webServer.host ?? "127.0.0.1"}:${ctx.webServer.port}`,
	});
	ctx.effect(() => ctx.webServer.register({ kind: "prefix", path: "/api/pets", handler: routeHandler(root, overlay) }), "dsh-pet: /api/pets routes");
	ctx.effect(() => {
		overlay.mount().catch((error) => {
			ctx.logger?.warn?.(`dsh-pet: desktop overlay mount failed: ${error instanceof Error ? error.message : String(error)}`);
		});
		return () => overlay.dispose();
	}, "dsh-pet: desktop overlay window");
	// Tray toggle (DSH Desktop only): one menu item flips the pet on/off.
	// `desktopRuntime` is launcher-provided; use ctx.get so plain `dsh web`
	// (no tray) stays a no-op without an inject declaration.
	ctx.effect(() => {
		const runtime = ctx.get?.("desktopRuntime");
		if (runtime === undefined || typeof runtime.registerTrayItem !== "function") return () => {};
		const item = {
			group: "tools",
			label: () => (petEnabled ? "关闭宠物" : "打开宠物"),
			invoke: () => setPetEnabled(!petEnabled),
		};
		let handle = null;
		try {
			handle = runtime.registerTrayItem(item);
		} catch (error) {
			ctx.logger?.warn?.(`dsh-pet: tray item unavailable: ${error instanceof Error ? error.message : String(error)}`);
			return () => {};
		}
		trayRefresh = handle.refresh;
		return () => {
			try {
				handle.dispose();
			} catch {
				/* best-effort */
			}
			if (trayRefresh === handle.refresh) trayRefresh = null;
		};
	}, "dsh-pet: tray pet toggle");
}

export { defaultPetsRoot, listPets, readPet };
