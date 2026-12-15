import { useSyncExternalStore } from "react";

// Real browser full screen for the whole page, top bar and menu included (button in the top bar, see Layout).
// The browser owns the state, so it also survives moving between pages inside the app; Esc leaves it.
type FullScreenDocument = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> };
type FullScreenElement = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> };

const current = () => {
  const doc = document as FullScreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
};

export function toggleFullScreen() {
  const doc = document as FullScreenDocument;
  if (current()) {
    void (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.())?.catch(() => {});
  } else {
    const root = document.documentElement as FullScreenElement;
    void (root.requestFullscreen?.() ?? root.webkitRequestFullscreen?.())?.catch(() => {});
  }
}

export function useFullScreen(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      document.addEventListener("fullscreenchange", onChange);
      document.addEventListener("webkitfullscreenchange", onChange);
      return () => {
        document.removeEventListener("fullscreenchange", onChange);
        document.removeEventListener("webkitfullscreenchange", onChange);
      };
    },
    () => current() !== null,
    () => false,
  );
}
