/** Frozen configurations. Dependency-free so the tool definition and acceptance load without the engine. */
export const CONFIGS = {
    M390: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true },
    D1280: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, hasTouch: false, isMobile: false },
} as const;
export type ConfigId = keyof typeof CONFIGS;
