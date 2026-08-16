/**
 * Shared dsh-pet rendering core.
 *
 * Used by two entry points:
 *  - src/client/index.js  — the DSH web client plugin (app window; live
 *    session snapshot, registered into the `shell.overlay` slot).
 *  - src/client/overlay.js — the standalone desktop overlay (transparent
 *    full-screen Electron window; session mood arrives via the host bridge
 *    `/api/pets/state` instead of a live snapshot).
 *
 * The pet is a CSS sprite animation over a Codex-format atlas
 * (1536x1872, 8 columns x 9 rows of 192x208 cells) served by the host plugin
 * at `/api/pets/<id>/spritesheet`, or a Live2D model rendered by PetLive2D.
 *
 * State mapping (session -> atlas row):
 *   idle      (0) no activity            review  (8) assistant streaming/thinking
 *   failed    (5) lastAgentError         waiting (6) pending interaction / idle running
 *   running   (7) running tool calls     waving (3) / jumping (4) click / double-click
 *
 * Interactions: drag to move, click to wave, double-click to jump,
 * right-click to shake. In the desktop overlay the element additionally
 * toggles OS-level click-through so everything else on screen stays usable.
 */
import { Component, useCallback, useEffect, useRef, useState } from "react";
import "./live2d/setup.js";
import PetLive2D, { LIVE2D_W, LIVE2D_H } from "./live2d/PetLive2D.js";
import { probe } from "./probe.js";

export const CELL_W = 192;
export const CELL_H = 208;
export const COLS = 8;
export const SCALE = 0.55;
export const PET_W = Math.round(CELL_W * SCALE);
export const PET_H = Math.round(CELL_H * SCALE);

export const ROWS = { idle: 0, runningRight: 1, runningLeft: 2, waving: 3, jumping: 4, failed: 5, waiting: 6, running: 7, review: 8 };
export const FRAMES = [6, 8, 8, 4, 5, 8, 6, 6, 6];
export const FPS = { idle: 4, runningRight: 10, runningLeft: 10, waving: 8, jumping: 8, failed: 6, waiting: 4, running: 8, review: 8 };

export const CSS = `
.dsh-pet-anchor{position:fixed;left:0;top:0;z-index:2147483000;pointer-events:none;user-select:none;-webkit-user-select:none}
.dsh-pet-anchor *{box-sizing:border-box}
.dsh-pet{position:absolute;pointer-events:auto;cursor:grab;touch-action:none;filter:drop-shadow(0 3px 6px rgba(0,0,0,.35))}
.dsh-pet:active{cursor:grabbing}
.dsh-pet-sprite{width:${PET_W}px;height:${PET_H}px;image-rendering:pixelated;background-repeat:no-repeat}
.dsh-pet-restore{position:fixed;right:16px;bottom:16px;pointer-events:auto;cursor:pointer;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));
  background:var(--dsw-alias-bg-float,rgba(28,30,36,.92));color:var(--dsw-alias-text-primary,#eee);
  border-radius:12px;padding:8px 12px;font:12px/1.5 system-ui,sans-serif}
.dsh-pet-hint{position:absolute;pointer-events:auto;bottom:16px;right:16px;max-width:260px;
  background:var(--dsw-alias-bg-float,rgba(28,30,36,.92));color:var(--dsw-alias-text-secondary,#ccc);
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));border-radius:12px;padding:10px 12px;
  font:12px/1.5 system-ui,sans-serif}
.dsh-pet-hint code{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:var(--dsw-alias-text-primary,#eee)}
.dsh-pet-hint-close{margin-left:10px;cursor:pointer;color:var(--dsw-alias-text-tertiary,#999);border:0;background:none;padding:0;font-size:14px;line-height:1}
.dsh-pet-live2d{position:relative;overflow:hidden}
.dsh-pet-live2d canvas{display:block}
.dsh-pet-live2d-status{position:absolute;inset:0;display:flex;align-items:flex-end;justify-content:center;padding-bottom:6px;
  font:12px/1.4 system-ui,sans-serif;color:var(--dsw-alias-text-secondary,#ccc);pointer-events:none}
.dsh-pet-debug-tab{position:absolute;right:4px;top:4px;z-index:5;pointer-events:auto;cursor:pointer;
  background:var(--dsw-alias-bg-float,rgba(28,30,36,.92));color:var(--dsw-alias-text-secondary,#ccc);
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));border-radius:8px;padding:3px 8px;font:11px/1.4 system-ui,sans-serif}
.dsh-pet-debug-panel{position:fixed;left:16px;top:16px;z-index:2147483001;width:300px;max-height:70vh;display:flex;flex-direction:column;
  background:var(--dsw-alias-bg-float,rgba(24,26,32,.96));color:var(--dsw-alias-text-primary,#eee);
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));border-radius:12px;font:12px/1.5 system-ui,sans-serif;
  box-shadow:0 8px 30px rgba(0,0,0,.4)}
.dsh-pet-debug-head{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));cursor:grab;touch-action:none}
.dsh-pet-debug-head span{flex:1;font-weight:600}
.dsh-pet-debug-head button{cursor:pointer;background:var(--dsw-alias-button-fill,rgba(255,255,255,.1));color:inherit;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.2));border-radius:6px;padding:2px 8px;font:11px/1.4 system-ui,sans-serif}
.dsh-pet-debug-body{overflow:auto;padding:8px 10px}
.dsh-pet-debug-empty{color:var(--dsw-alias-text-tertiary,#999)}
.dsh-pet-debug-row{display:grid;grid-template-columns:86px 1fr 40px;align-items:center;gap:6px;padding:2px 0}
.dsh-pet-debug-name{color:var(--dsw-alias-text-secondary,#ccc);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-pet-debug-row input{width:100%;accent-color:#7d92c4}
.dsh-pet-debug-value{color:var(--dsw-alias-text-tertiary,#999);text-align:right;font-variant-numeric:tabular-nums}
`;

export const STORAGE_POS = "dsh-pet:position";
export const STORAGE_PET = "dsh-pet:selected";
export const STORAGE_HINT = "dsh-pet:hint-dismissed";
export const STORAGE_ENABLED = "dsh-pet:enabled";

/**
 * Padding between the overlay window edge and the pet (covers the sprite jump
 * lift). Mirrored in the host (lib/index.js). The pet renders at this fixed
 * offset inside the small pet window; dragging moves the window itself.
 */
export const OVERLAY_PAD = 48;

const STYLE_TAG = "dsh-pet/pet.css";

/**
 * Inject the pet stylesheet into the current document (idempotent).
 * The app window injects it from the plugin's apply(); the standalone
 * overlay page has no plugin shell, so PetDisplay injects it itself.
 */
export function ensurePetStyles() {
	if (typeof document === "undefined") return;
	if (document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG)}]`) !== null) return;
	const tag = document.createElement("style");
	tag.dataset.plugin = "dsh-pet";
	tag.dataset.pluginCss = STYLE_TAG;
	tag.textContent = CSS;
	document.head.appendChild(tag);
}

/** Derive the pet mood from a session conversation snapshot. */
export function deriveState(snap) {
	if (snap === null || snap === undefined) return "idle";
	if (snap.lastAgentError) return "failed";
	if (snap.running === true) {
		if (snap.runningCalls !== undefined && snap.runningCalls.length > 0) return "running";
		if (snap.partial) return "review";
		return "waiting";
	}
	if (snap.pending !== undefined && snap.pending.length > 0) return "waiting";
	return "idle";
}

/**
 * Turn the host bridge payload (desktop overlay mode) back into a synthetic
 * session snapshot so PetDisplay can run the exact same state derivation.
 * The app window reports { state, toolName } via POST /api/pets/state.
 */
export function bridgeToSnapshot(bridged) {
	if (bridged === null || typeof bridged !== "object") return null;
	switch (bridged.state) {
		case "failed":
			return { lastAgentError: true };
		case "running":
			return { running: true, runningCalls: [{ name: typeof bridged.toolName === "string" ? bridged.toolName : "" }] };
		case "review":
			return { running: true, partial: true };
		case "waiting":
			return { running: true, pending: [{}] };
		default:
			return null;
	}
}

/** Pet catalog, fetched from the host plugin and polled so new pets appear. */
export function usePets() {
	const [pets, setPets] = useState([]);
	useEffect(() => {
		let alive = true;
		const load = () => {
			fetch("/api/pets", { cache: "no-store" })
				.then((r) => (r.ok ? r.json() : Promise.reject(new Error(`status ${r.status}`))))
				.then((list) => {
					if (!alive) return;
					setPets(Array.isArray(list) ? list : []);
					probe("pets-loaded", { count: Array.isArray(list) ? list.length : -1, ids: Array.isArray(list) ? list.map((p) => p.id) : [] });
				})
				.catch((error) => {
					if (alive) probe("pets-error", { message: String(error?.message ?? error) });
				});
		};
		load();
		const timer = setInterval(load, 30000);
		return () => {
			alive = false;
			clearInterval(timer);
		};
	}, []);
	return pets;
}

/** Stable 100ms re-render ticker driving sprite frames and mood expiry. */
export function useTicker() {
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setTick((t) => t + 1), 100);
		return () => clearInterval(timer);
	}, []);
}

export function loadPosition() {
	try {
		const raw = localStorage.getItem(STORAGE_POS);
		if (raw !== null) {
			const parsed = JSON.parse(raw);
			if (typeof parsed?.x === "number" && typeof parsed?.y === "number") return { x: parsed.x, y: parsed.y };
		}
	} catch {
		/* storage unavailable */
	}
	return null;
}

/**
 * Pet on/off state.
 *
 * Authority is the host bridge (/api/pets/state -> enabled, persisted by the
 * host and toggled from the tray); localStorage is only a fast-path cache for
 * instant feedback. Right-clicking the pet turns it off; the tray menu (or
 * the restore chip in the app window) turns it back on.
 */
export function usePetEnabled() {
	const [enabled, setEnabled] = useState(() => {
		try {
			return localStorage.getItem(STORAGE_ENABLED) !== "0";
		} catch {
			return true;
		}
	});
	useEffect(() => {
		let alive = true;
		const tick = async () => {
			try {
				const response = await fetch("/api/pets/state", { cache: "no-store" });
				if (!response.ok) return;
				const data = await response.json();
				if (alive && data !== null && typeof data === "object" && typeof data.enabled === "boolean") setEnabled(data.enabled);
			} catch {
				/* bridge is best-effort; keep the local value */
			}
		};
		tick();
		const timer = setInterval(tick, 1000);
		return () => {
			alive = false;
			clearInterval(timer);
		};
	}, []);
	const setPetEnabled = useCallback((value) => {
		setEnabled(value);
		try {
			localStorage.setItem(STORAGE_ENABLED, value ? "1" : "0");
		} catch {
			/* ignore */
		}
		fetch("/api/pets/state", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ enabled: value }),
		}).catch(() => {});
	}, []);
	return [enabled, setPetEnabled];
}

/** Render-error boundary shared by the app-window pet and the overlay pet. */
export class RenderBoundary extends Component {
	constructor(props) {
		super(props);
		this.state = { error: null };
	}
	static getDerivedStateFromError(error) {
		return { error };
	}
	componentDidCatch(error) {
		probe("render-error", { message: String(error?.message ?? error), stack: String(error?.stack ?? "") });
	}
	render() {
		if (this.state.error !== null) return null;
		return this.props.children;
	}
}

/**
 * The pet itself: sprite/Live2D render, position state, drag, moods, hint.
 *
 * @param snapshot  session snapshot (app window) or synthetic bridge snapshot
 *                  (desktop overlay); passed through deriveState().
 * @param showHint  show the first-run hint when no pet is installed
 *                  (app window only — the overlay is click-through chrome).
 */
export function PetDisplay({ snapshot, showHint = true }) {
	const pets = usePets();
	useTicker();

	// Inject the pet stylesheet. The app window's plugin apply() also does
	// this (idempotent); the standalone overlay page needs it to position
	// the pet absolutely — without it the pet sits in-flow and cannot move.
	useEffect(() => {
		ensurePetStyles();
	}, []);

	const [selected, setSelected] = useState(() => {
		try {
			// Deep link: ?dsh-pet=<id> wins for the first mount of the page.
			const query = new URLSearchParams(location.search).get("dsh-pet");
			if (query !== null && query.length > 0) return query;
			return localStorage.getItem(STORAGE_PET) ?? null;
		} catch {
			return null;
		}
	});
	const [position, setPosition] = useState(() => loadPosition());
	const [mood, setMood] = useState(null); // { state, start } one-shot override
	const [enabled, setPetEnabled] = usePetEnabled();
	const [hintDismissed, setHintDismissed] = useState(() => {
		try {
			return localStorage.getItem(STORAGE_HINT) === "1";
		} catch {
			return true;
		}
	});
	const dragRef = useRef(null);
	const dimsRef = useRef({ w: PET_W, h: PET_H });
	const positionRef = useRef(position);
	positionRef.current = position;

	// Desktop overlay mode: the page runs inside the small pet window owned by
	// the host; the window follows the pet and positions are screen coords.
	const isOverlay = typeof window?.dshPetOverlay?.move === "function";

	// Pick the effective pet: sticky selection when still installed, else first.
	const pet =
		pets.find((candidate) => candidate.id === selected) ?? pets.find((candidate) => candidate.id === "dsh-kitten") ?? pets[0] ?? null;
	const petDims = pet !== null && pet.kind === "live2d" ? { w: LIVE2D_W, h: LIVE2D_H } : { w: PET_W, h: PET_H };
	dimsRef.current = petDims;

	useEffect(() => {
		if (pet !== null && pet.id !== selected) {
			setSelected(pet.id);
			try {
				localStorage.setItem(STORAGE_PET, pet.id);
			} catch {
				/* ignore */
			}
		}
	}, [pet, selected]);

	// Keep the initial position in view (bottom-right, 16px margin). In the
	// desktop overlay the host placed the window already — skip local math.
	useEffect(() => {
		if (isOverlay) return;
		if (position !== null) return;
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		setPosition({ x: Math.max(16, vw - dimsRef.current.w - 16), y: Math.max(16, vh - dimsRef.current.h - 16) });
	}, [position, isOverlay]);

	// Re-clamp into the viewport when the pet's kind/dimensions change (the
	// initial spot is computed with sprite dims before the pet list loads).
	// Overlay mode: positions are screen coordinates owned by the host.
	useEffect(() => {
		if (isOverlay) return;
		if (position === null) return;
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const dims = dimsRef.current;
		const cx = Math.min(position.x, vw - dims.w);
		const cy = Math.min(position.y, vh - dims.h);
		if (cx !== position.x || cy !== position.y) setPosition({ x: cx, y: cy });
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [petDims.w, petDims.h, isOverlay]);

	const triggerMood = useCallback((state) => {
		setMood({ state, start: Date.now() });
		probe("mood", { state });
	}, []);

	// Single click = nod (点头). Double-click deliberately has no animation.
	const onPetClick = useCallback(() => {
		triggerMood("waving");
	}, [triggerMood]);

	// Right-click: turn the pet off (the tray menu — or the restore chip in
	// the app window — turns it back on).
	const onPetContextMenu = useCallback(
		(e) => {
			e.preventDefault();
			setPetEnabled(false);
			probe("pet-disabled", {});
		},
		[setPetEnabled],
	);

	// One-shot mood expiry.
	useEffect(() => {
		if (mood === null) return;
		const frames = FRAMES[ROWS[mood.state]];
		const duration = (frames / FPS[mood.state]) * 1000 + 500;
		const timer = setTimeout(() => setMood(null), duration);
		return () => clearTimeout(timer);
	}, [mood]);

	// Drag to move. Capture is taken on the pet element itself so that
	// pointermove/pointerup keep targeting the element that owns the handlers;
	// the base position is read from the dragged element (its offsetParent is
	// the fixed anchor), and the final position travels in the drag record so
	// the release handler never sees a stale state closure.
	//
	// IMPORTANT: in the desktop overlay the WINDOW moves with the pet, so
	// window-relative clientX/Y would drift under a stationary cursor and
	// oscillate the position. Deltas must come from screen-absolute
	// screenX/screenY there; the in-window (browser/fallback) mode keeps using
	// clientX/Y against the page viewport.
	const onPointerDown = useCallback((e) => {
		if (e.button !== 0) return;
		const target = e.currentTarget;
		const base = positionRef.current ?? { x: 0, y: 0 };
		dragRef.current = {
			startX: e.clientX,
			startY: e.clientY,
			screenStartX: e.screenX,
			screenStartY: e.screenY,
			baseX: base.x,
			baseY: base.y,
			x: base.x,
			y: base.y,
			lastX: e.clientX,
			lastY: e.clientY,
			lastT: e.timeStamp,
			vx: 0,
			vy: 0,
			moved: false,
			pointerId: e.pointerId,
		};
		try {
			target.setPointerCapture(e.pointerId);
		} catch {
			/* capture is best-effort; handlers fall back to bubbling */
		}
	}, []);
	const onPointerMove = useCallback((e) => {
		const drag = dragRef.current;
		if (drag === null || e.pointerId !== drag.pointerId || (e.buttons & 1) === 0) return;
		const overlayMode = typeof window?.dshPetOverlay?.move === "function";
		const px = overlayMode ? e.screenX : e.clientX;
		const py = overlayMode ? e.screenY : e.clientY;
		const dx = px - (overlayMode ? drag.screenStartX : drag.startX);
		const dy = py - (overlayMode ? drag.screenStartY : drag.startY);
		if (!drag.moved && Math.hypot(dx, dy) < 4) return;
		drag.moved = true;
		// Track velocity for fling detection.
		const now = e.timeStamp;
		const dt = Math.max(1, now - drag.lastT);
		drag.vx = ((px - drag.lastX) / dt) * 1000; // px/s
		drag.vy = ((py - drag.lastY) / dt) * 1000;
		drag.lastX = px;
		drag.lastY = py;
		drag.lastT = now;
		const intentX = drag.baseX + dx;
		const intentY = drag.baseY + dy;
		const bridge = window.dshPetOverlay;
		if (bridge !== undefined && typeof bridge.move === "function") {
			// Desktop overlay: the window follows the pet; the host clamps to
			// the whole desktop and replies with the final position.
			bridge.move(intentX, intentY).then((clamped) => {
				if (clamped !== null && typeof clamped === "object" && typeof clamped.x === "number" && typeof clamped.y === "number") {
					drag.x = clamped.x;
					drag.y = clamped.y;
					setPosition({ x: clamped.x, y: clamped.y });
				}
			}).catch(() => {});
		} else {
			// In-window (browser / fallback): clamp into the page viewport.
			const vw = window.innerWidth;
			const vh = window.innerHeight;
			const dims = dimsRef.current;
			const x = Math.min(Math.max(0, intentX), vw - dims.w);
			const y = Math.min(Math.max(0, intentY), vh - dims.h);
			drag.x = x;
			drag.y = y;
			setPosition({ x, y });
		}
	}, []);
	const endDrag = useCallback((e) => {
		const drag = dragRef.current;
		if (drag === null || e.pointerId !== drag.pointerId) return;
		dragRef.current = null;
		if (!drag.moved) return;
		try {
			localStorage.setItem(STORAGE_POS, JSON.stringify({ x: drag.x, y: drag.y }));
		} catch {
			/* ignore */
		}
	}, []);

	// Desktop overlay: adopt the host-authoritative pet position once (the
	// window was already placed from persisted state), and size the window to
	// the pet's dims. The pet renders at a fixed offset inside the window.
	useEffect(() => {
		const bridge = window.dshPetOverlay;
		if (bridge === undefined || typeof bridge.sync !== "function") return;
		let alive = true;
		bridge
			.sync()
			.then((reply) => {
				if (!alive || reply === null || typeof reply !== "object") return;
				if (typeof reply.x === "number" && typeof reply.y === "number") {
					setPosition({ x: reply.x, y: reply.y });
					try {
						localStorage.setItem(STORAGE_POS, JSON.stringify({ x: reply.x, y: reply.y }));
					} catch {
						/* ignore */
					}
				}
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, []);
	useEffect(() => {
		const bridge = window.dshPetOverlay;
		if (bridge === undefined || typeof bridge.resize !== "function") return;
		const dims = dimsRef.current;
		bridge.resize(dims.w + OVERLAY_PAD * 2, dims.h + OVERLAY_PAD * 2).catch(() => {});
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [petDims.w, petDims.h]);

	let content = null;
	if (!enabled) {
		// Pet turned off: hide it. The overlay stays fully click-through; the
		// tray menu restores it in desktop mode, the chip below in the app
		// window (browser mode / overlay-unavailable fallback).
		if (showHint) {
			content = (
				<div className="dsh-pet-anchor">
					<button className="dsh-pet-restore" onClick={() => setPetEnabled(true)}>
						🐾 打开宠物
					</button>
				</div>
			);
		}
	} else if (pets.length === 0) {
		if (showHint && !hintDismissed) {
			content = (
				<div className="dsh-pet-anchor">
					<div className="dsh-pet-hint">
						<span>
							把宠物放进 <code>~/.dsh/pets/&lt;名字&gt;/</code>（pet.json + spritesheet），刷新页面就会出现桌宠。
						</span>
						<button
							className="dsh-pet-hint-close"
							aria-label="关闭提示"
							onClick={() => {
								setHintDismissed(true);
								try {
									localStorage.setItem(STORAGE_HINT, "1");
								} catch {
									/* ignore */
								}
							}}
						>
							✕
						</button>
					</div>
				</div>
			);
		}
	} else if (pet !== null && position !== null) {
		const isLive2D = pet.kind === "live2d";
		const now = Date.now();
		const derived = deriveState(snapshot);
		const state = mood !== null && now - mood.start < (FRAMES[ROWS[mood.state]] / FPS[mood.state]) * 1000 ? mood.state : derived;

		// Player-side parabolic lift for sprite pets only: the atlas jump row
		// is subtle and clipped at the cell edges; Live2D models hop in-model.
		let jumpLift = 0;
		let spriteStyle = null;
		if (!isLive2D) {
			const row = ROWS[state];
			const frameMs = 1000 / FPS[state];
			const frame = mood !== null && state === mood.state
				? Math.min(Math.floor((now - mood.start) / frameMs), FRAMES[row] - 1)
				: Math.floor(now / frameMs) % FRAMES[row];
			spriteStyle = {
				backgroundImage: `url(/api/pets/${encodeURIComponent(pet.id)}/spritesheet)`,
				backgroundSize: `${CELL_W * COLS * SCALE}px ${CELL_H * 9 * SCALE}px`,
				backgroundPosition: `-${frame * CELL_W * SCALE}px -${row * CELL_H * SCALE}px`,
			};
			if (state === "jumping" && mood !== null) {
				const progress = Math.min((now - mood.start) / (FRAMES[row] * frameMs), 1);
				jumpLift = Math.round(Math.sin(Math.PI * progress) * 40);
			}
		}

		content = (
			<div className="dsh-pet-anchor">
				<div
					className="dsh-pet"
					style={{
						// Desktop overlay: the pet sits at a fixed offset inside
						// the small pet window; the window itself follows the
						// drag. In-window mode: position state directly.
						left: isOverlay ? OVERLAY_PAD : position.x,
						top: isOverlay ? OVERLAY_PAD : position.y,
						transform: jumpLift > 0 ? `translateY(-${jumpLift}px)` : undefined,
					}}
					onClick={onPetClick}
					onContextMenu={onPetContextMenu}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={endDrag}
					onPointerCancel={endDrag}
				>
					{isLive2D ? <PetLive2D pet={pet} mood={mood} state={state} /> : <div className="dsh-pet-sprite" style={spriteStyle} />}
				</div>
			</div>
		);
	}
	return <RenderBoundary>{content}</RenderBoundary>;
}
