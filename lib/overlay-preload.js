/**
 * dsh-pet overlay preload (sandboxed).
 *
 * Runs inside the small transparent always-on-top pet window created by the
 * host plugin. Exposes the window-driving bridge: the renderer reports the
 * pet's desired screen position while dragging, and the host clamps it into
 * the display union and moves the window (the window follows the pet 1:1, so
 * no OS-level click-through toggling is needed — everything outside the small
 * window is naturally click-through).
 */
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("dshPetOverlay", {
	/** @returns {Promise<{x: number, y: number, pad: number}>} current pet top-left on screen. */
	sync() {
		return ipcRenderer.invoke("dsh-pet:overlay", { type: "sync" });
	},
	/** Move the pet to (x, y) on screen; resolves with the clamped position. */
	move(x, y) {
		return ipcRenderer.invoke("dsh-pet:overlay", { type: "move", x, y });
	},
	/** Size the window to the pet's dims plus padding. */
	resize(width, height) {
		return ipcRenderer.invoke("dsh-pet:overlay", { type: "resize", width, height });
	},
});
