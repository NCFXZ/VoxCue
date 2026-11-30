/** Available native effects. Shared controls remain visible when an effect is pending. */
export interface PresentationCapabilities {
  readonly frostedTransparency: boolean;
  readonly nativeTheme: boolean;
  readonly screenCapturePermission: boolean;
  readonly interviewMousePassthrough: boolean;
  readonly interviewIconVisibility: boolean;
}

export const pendingPresentation: PresentationCapabilities = Object.freeze({
  frostedTransparency: false,
  nativeTheme: false,
  screenCapturePermission: false,
  interviewMousePassthrough: false,
  interviewIconVisibility: false,
});

/** CSS pixels relative to the owning web contents. Only geometry and theme cross the bridge. */
export interface ApiKeyField {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Visible edges in CSS pixels relative to the full slot. Omitted when fully visible. */
  clip?: { left: number; top: number; right: number; bottom: number };
  dark: boolean;
  /** Resolved opaque sRGB colors of the surrounding field. */
  background?: string;
  foreground?: string;
  /** Initial presentation only; later layout changes never move focus. Defaults to true. */
  focus?: boolean;
}
export type ApiKeyPromptCommand =
  | { action: 'layout'; field: ApiKeyField }
  | { action: 'visibility'; visible: boolean }
  | { action: 'submit' | 'cancel' | 'focus' | 'blur' };
