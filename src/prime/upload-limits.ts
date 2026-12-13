/**
 * The relay always answers JSON, so a non-JSON reply came from the gateway in front of it (Traefik/Pangolin):
 * say so and quote its words. 2026-12-06: five 15 MiB photos failed as a bare "non-JSON response (502)"; it
 * was Traefik's 60 s request read limit ("Bad Gateway"), never the relay.
 */
export function nonJsonError(method: string, path: string, status: number, body: string): string {
	const words = body.replace(/\s+/g, " ").trim().slice(0, 120);
	return `prime relay ${method} ${path}: the gateway in front of the relay answered ${status}${words ? ` "${words}"` : ""} (the relay never replied)`;
}

/**
 * Time allowed for one upload of a batch sent together: 90 s plus 1 s per 100 KB of the WHOLE batch (the
 * files share the link), at most 15 min, the gateway's request read limit. Five 21 MB photos get the 15 min.
 */
export const UPLOAD_BASE_MS = 90_000;
export const UPLOAD_MAX_MS = 900_000;
export function uploadTimeoutMs(batchBase64Chars: number): number {
	const bytes = Math.max(0, batchBase64Chars) * 0.75;
	return Math.min(UPLOAD_MAX_MS, UPLOAD_BASE_MS + Math.ceil(bytes / 100_000) * 1000);
}

/**
 * One raw file (POST .../files/raw, 2026-12-13): 90 s plus 1 s per 100 KB, at most 15 min, the gateway's request read
 * limit. From London the link ran at about 280 KB/s (2026-12-13 probe), so about 250 MB fits in the 15 min.
 */
export function rawUploadTimeoutMs(bytes: number): number {
	return Math.min(UPLOAD_MAX_MS, UPLOAD_BASE_MS + Math.ceil(Math.max(0, bytes) / 100_000) * 1000);
}
