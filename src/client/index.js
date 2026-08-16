/**
 * dsh-pet-live2d client plugin (app window / browser half).
 *
 * Registers the pet into the `shell.overlay` slot of the DSH web GUI.
 *
 * Two presentation modes:
 *
 *  - Browser / plain web: the pet renders inside the page (viewport-bounded
 *    drag). Unchanged legacy behavior.
 *  - Desktop (DSH Desktop Electron shell, `?dsh-desktop-mode=...` present):
 *    the visible pet lives in the transparent full-screen overlay BrowserWindow
 *    owned by the host plugin, so it can be dragged across the whole screen.
 *    This component stays mounted here only to (a) learn whether the overlay
 *    is alive via GET /api/pets/state and (b) report the session-derived mood
 *    via POST /api/pets/state — the overlay polls that bridge and animates
 *    accordingly. If the overlay is unavailable (e.g. Linux), it falls back to
 *    rendering the in-window pet as before.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { PetDisplay, CSS, deriveState } from "./pet.js";
import { probe } from "./probe.js";

export const inject = ["slots", "sessions"];

/** True when this page runs inside the DSH Desktop Electron window. */
function isDesktopWindow() {
	try {
		return new URLSearchParams(location.search).get("dsh-desktop-mode") !== null;
	} catch {
		return false;
	}
}

/** Read the current session's live conversation snapshot (null when none). */
function useCurrentSnapshot(sessions) {
	const list = useSyncExternalStore(
		(cb) => sessions.list.subscribe(cb),
		() => sessions.list.getSnapshot(),
		() => sessions.list.getSnapshot(),
	);
	const currentId = list.current;
	const face = currentId !== undefined ? (sessions.binding(currentId)?.session ?? null) : null;
	const subscribe = useCallback(
		(cb) => {
			if (face === null) return () => {};
			return face.subscribe(cb);
		},
		[face],
	);
	return useSyncExternalStore(
		subscribe,
		() => (face === null ? null : face.getSnapshot()),
		() => null,
	);
}

/**
 * Desktop-mode bridge to the host overlay window: polls liveness and reports
 * the session mood so the full-screen pet keeps reacting to the session.
 */
function DesktopGate({ snapshot }) {
	const [bridge, setBridge] = useState(null); // { overlayAlive, state, toolName, petId, time } | null
	const lastReportRef = useRef("");
	const failuresRef = useRef(0);

	// Poll the host bridge (overlay liveness + latest report). A few
	// consecutive failures (e.g. the pre-upgrade host without /api/pets/state)
	// degrade gracefully to the in-window pet instead of hiding it forever.
	useEffect(() => {
		let alive = true;
		const tick = async () => {
			try {
				const response = await fetch("/api/pets/state", { cache: "no-store" });
				if (!response.ok) throw new Error(`status ${response.status}`);
				const data = await response.json();
				if (!alive) return;
				failuresRef.current = 0;
				if (data !== null && typeof data === "object") setBridge(data);
			} catch {
				if (!alive) return;
				failuresRef.current += 1;
				if (failuresRef.current >= 4) setBridge({ overlayAlive: false });
			}
		};
		tick();
		const timer = setInterval(tick, 1200);
		return () => {
			alive = false;
			clearInterval(timer);
		};
	}, []);

	// Report the derived mood whenever it changes. Only meaningful while the
	// overlay is alive; harmless otherwise.
	useEffect(() => {
		if (bridge === null || bridge.overlayAlive !== true) return;
		const state = deriveState(snapshot);
		const toolName = snapshot?.runningCalls?.[0]?.name;
		let petId = null;
		try {
			petId = localStorage.getItem("dsh-pet:selected");
		} catch {
			/* ignore */
		}
		const body = JSON.stringify({ state, toolName, petId });
		if (lastReportRef.current === body) return;
		lastReportRef.current = body;
		fetch("/api/pets/state", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body,
		}).catch(() => {});
	}, [snapshot, bridge]);

	if (bridge === null) return null; // liveness unknown yet — avoid a double pet
	if (bridge.overlayAlive === true) return null; // the pet lives in the overlay window
	return <PetDisplay snapshot={snapshot} />; // overlay unavailable — in-window fallback
}

function createPetOverlay(sessions) {
	return function PetOverlay() {
		const snapshot = useCurrentSnapshot(sessions);
		if (isDesktopWindow()) return <DesktopGate snapshot={snapshot} />;
		return <PetDisplay snapshot={snapshot} />;
	};
}

export function apply(ctx) {
	const PetOverlay = createPetOverlay(ctx.sessions);
	ctx.effect(() => {
		try {
			const dispose = ctx.slots.register({ name: "shell.overlay", id: "dsh-pet" }, PetOverlay);
			probe("mounted", { hasSlots: ctx.slots !== undefined, hasSessions: ctx.sessions !== undefined });
			return () => dispose();
		} catch (error) {
			probe("apply-error", { message: String(error?.message ?? error), stack: String(error?.stack ?? "") });
			ctx.logger?.warn?.(error);
			return () => {};
		}
	}, "dsh-pet: shell.overlay registration");
	ctx.effect(() => {
		const tagId = "dsh-pet/pet.css";
		if (document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-pet";
			tag.dataset.pluginCss = tagId;
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}
		return () => {
			document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`)?.remove();
		};
	}, "dsh-pet: style tag");
}
