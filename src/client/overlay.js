/**
 * dsh-pet overlay entry (desktop full-screen mode).
 *
 * Loaded ONLY inside the transparent Electron overlay BrowserWindow created
 * by the host plugin (GET /api/pets/overlay). This is a standalone bundle:
 * React is bundled in, the DSH module loader is not involved.
 *
 * The window covers every display, so PetDisplay's drag clamp — which uses
 * window.innerWidth/innerHeight — naturally spans the whole desktop. Session
 * mood is not available here (no sessions service in this window); instead
 * the host bridge GET /api/pets/state is polled, and the app window's client
 * half keeps it fresh via POST /api/pets/state. OS-level click-through is
 * toggled by PetDisplay through the preload bridge (window.dshPetOverlay).
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { PetDisplay, bridgeToSnapshot } from "./pet.js";
import { probe } from "./probe.js";

const POLL_MS = 200;

export function mount(root) {
	const host = createRoot(root);
	host.render(<OverlayApp />);
	return () => host.unmount();
}

function OverlayApp() {
	const [bridged, setBridged] = useState(null);
	useEffect(() => {
		let alive = true;
		const load = async () => {
			try {
				const response = await fetch("/api/pets/state", { cache: "no-store" });
				if (!response.ok) return;
				const data = await response.json();
				if (alive) setBridged(data);
			} catch {
				/* bridge is best-effort */
			}
		};
		load();
		probe("overlay-mounted", {});
		const timer = setInterval(load, POLL_MS);
		return () => {
			alive = false;
			clearInterval(timer);
		};
	}, []);
	return <PetDisplay snapshot={bridgeToSnapshot(bridged)} showHint={false} />;
}
