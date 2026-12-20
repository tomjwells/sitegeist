/// <reference path="./utils/i18n-extension.ts" />

/** Set by the header +/- button (sidepanel.ts); read by the patched pi-web-ui ToolMessage (scripts/build.mjs). */
declare var __sgToolCallsCollapsed: boolean | undefined;
/** Firefox / Zen sidebar: what the start found in its stored place and did with it (utils/panel-place.ts). */
declare var __sgSidebarPlace: { back: string | null; leftAgoMs: number | null; seenAgoMs: number | null } | undefined;
