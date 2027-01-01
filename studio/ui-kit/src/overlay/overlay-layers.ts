/**
 * Canonical z-index layering scale for Studio UI Kit overlays.
 * Guarantees child modals, confirmations, and popovers opened from inside a
 * UIDrawer or UIModal always stack strictly above their parent surface and backdrop.
 */
export const UI_OVERLAY_Z_INDEX = {
  drawer: 560,
  modal: 620,
  confirmModal: 660,
  popover: 720,
  toast: 800,
  top: 900,
} as const;
