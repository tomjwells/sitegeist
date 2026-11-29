import { chunkMarkdown, ESTIMATED_CHARS_PER_SECOND, targetsForRate } from "./chunk.js";
import { messageKey } from "./message-key.js";
import { errorNote, fetchVoices, pickVoice, SpeakError, synthesize } from "./speak-client.js";
import { DEFAULT_SPEAK_RATE, locateInParts, validRate } from "./timeline.js";

/**
 * The read-aloud player (Tom, 2026-11-07). One audio element for the whole panel, so only one message plays at a
 * time. A message is split into chunks (chunk.ts); chunk 1 plays as soon as it arrives, and from the first click
 * speak is kept busy with the next chunk not yet rendered, one request at a time, to the end of the message (pump). Every fetched chunk stays in memory per voice + message, so a replay is instant (the
 * newest 40 messages are kept). Requests still running when Tom stops are left to finish, so they land in the cache.
 * Never logs the message text.
 *
 * A failure never closes the player (Tom, 2026-11-29: "Even if for some reason the audio generation fails, why does the
 * playback bar suddenly go. I didn't tell it to go!"). The run stays open in phase "error" at the position it reached,
 * the bar and the button show why, and Try again (or play, or a seek) carries on from there. When speak did not answer
 * at all (network drop, timeout, 503) the player tries again by itself after 3 s, 10 s and 30 s. Only Tom closes it:
 * the bar's X, the message's own button, another message, a chat switch; or the message reaching its end.
 *
 * Player controls (Tom, 2026-11-09: "as fully featured as in the youtube extension"): pause/resume, seek anywhere on
 * one timeline across all chunks (timeline.ts), skip, and playback speed. The player bar (components/SpeakBar.ts)
 * drives these; the "time" event fires when the position or the timeline's length changes, "change" when the phase
 * or a note changes. Seeking into a chunk that is not rendered yet shows the spinner and fetches it first.
 */

export type SpeakPhase = "idle" | "loading" | "playing" | "paused" | "error";

interface Entry {
	chunks: string[];
	/** Blob = audio; "skip" = speak said there is nothing to read in this chunk (422, e.g. a code block). */
	audio: Array<Blob | "skip" | undefined>;
	urls: Array<string | undefined>;
	/** Real length of each rendered chunk in seconds (speak's header, else the audio element's metadata). */
	seconds: Array<number | undefined>;
}

interface Source {
	entry: Entry;
	cacheKey: string;
	url: string;
	voice: string;
}

interface Run {
	id: number;
	key: string;
	/** The message's Markdown, for a retry that has to start over (the voice list failed). */
	text: string;
	/** Chunk requests of this run that failed: not tried again in this run. */
	failed: Map<number, unknown>;
	/** Set once the voice is known. */
	src: Source | undefined;
	playedAny: boolean;
	/** True while the pump has a request out (see pump). */
	pumping: boolean;
	/** Why the run is in phase "error" (shown in the bar and next to the button). */
	error: string | undefined;
	/** Automatic retries since the audio last played (see RETRY_DELAYS_MS). */
	retries: number;
	retryTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface SpeakStatus {
	phase: SpeakPhase;
	message: string | null;
	chunkIndex: number;
	chunkCount: number;
	played: number[];
	fetched: number[];
	currentTime: number;
	duration: number;
	paused: boolean;
	muted: boolean;
	/** Position and length on the whole-message timeline, in seconds of audio at 1x. */
	position: number;
	/** See SpeakProgress.buffered. */
	buffered: number;
	total: number;
	rate: number;
	playbackRate: number;
	cachedMessages: number;
	lastNote: string | null;
	/** What went wrong last, for diagnosis (e.g. "playback failed (NotSupportedError)"). Never message text. */
	lastError: string | null;
	/** The audio element's last events ("playing 2 @0.00" = event, chunk, currentTime), newest last. */
	events: string[];
}

/** What the player bar shows. */
export interface SpeakProgress {
	phase: SpeakPhase;
	position: number;
	total: number;
	rate: number;
	/** End of the audio rendered without a gap from the current chunk on (seconds at 1x): the bar's "ready" mark. */
	buffered: number;
	/** In phase "error": what went wrong, e.g. "speak is offline (M4 asleep?) · trying again". */
	note: string | null;
}

const MAX_ENTRIES = 40;
const VOICES_FRESH_MS = 10 * 60_000;
/** Automatic retries when speak did not answer (offline / timeout / 503): after 3 s, 10 s, 30 s, then Tom decides. */
export const RETRY_DELAYS_MS: readonly number[] = [3_000, 10_000, 30_000];
const round2 = (n: number) => Math.round(n * 100) / 100;

export class SpeakPlayer extends EventTarget {
	private audio: HTMLAudioElement | undefined;
	private readonly entries = new Map<string, Entry>();
	private readonly inflight = new Map<string, Promise<Blob | "skip">>();
	private readonly attached = new Map<string, number>();
	private run: Run | undefined;
	private runSeq = 0;
	private phase: SpeakPhase = "idle";
	private voices: { url: string; names: string[]; at: number } | undefined;
	private rate = DEFAULT_SPEAK_RATE;
	/** The chunk the player is on (playing, paused on, or waiting for). */
	private part = 0;
	/** Where in that chunk to start once its audio has loaded. */
	private pendingSeek = 0;
	/** Play as soon as the chunk has loaded (false = Tom paused while it was loading, or seeked while paused). */
	private wantPlay = true;
	/** True from a chunk switch until its audio is actually playing: pause events in between are not Tom's. */
	private switching = false;
	/** Bumped by every chunk switch, so an older switch still waiting for its audio gives way. */
	private switchSeq = 0;
	/** The chunk whose audio is in the audio element / whose metadata has loaded / that was counted as played. */
	private srcPart = -1;
	private loadedPart = -1;
	private startedPart = -1;
	private trace = {
		chunkIndex: -1,
		chunkCount: 0,
		played: [] as number[],
		fetched: [] as number[],
		lastNote: null as string | null,
		lastError: null as string | null,
	};

	private events: string[] = [];

	private readonly config: () => { url: string; enabled: boolean };
	private readonly agent: () => string | null;

	constructor(config: () => { url: string; enabled: boolean }, agent: () => string | null) {
		super();
		this.config = config;
		this.agent = agent;
	}

	/** What the button for this message shows. */
	view(key: string): { phase: SpeakPhase; note: string | undefined } {
		const run = this.run;
		if (run?.key !== key) return { phase: "idle", note: undefined };
		return { phase: this.phase, note: this.phase === "error" ? run.error : undefined };
	}

	/** Click: start this message (stopping any other); on the open one: try again after a failure, else stop. */
	toggle(text: string): void {
		const key = messageKey(text);
		if (this.run?.key === key) {
			if (this.phase === "error") this.retry();
			else this.stop();
		} else void this.start(text, key);
	}

	/** After a failure: carry on from where it stopped. Does nothing in any other phase. */
	retry(): void {
		const run = this.run;
		if (!run || this.phase !== "error") return;
		this.clearRetry(run);
		run.error = undefined;
		this.wantPlay = true;
		this.setPhase("loading");
		if (!run.src) void this.start(run.text, run.key, run.retries);
		else void this.playPart(run, this.part, this.pendingSeek);
	}

	stop(): void {
		if (!this.run) return;
		this.clearRetry(this.run);
		this.run = undefined;
		this.switchSeq++;
		this.switching = false;
		this.audio?.pause();
		this.setPhase("idle");
	}

	/** Pause, or carry on. While a chunk is still rendering, pause means "do not start when it arrives". */
	togglePause(): void {
		const run = this.run;
		if (!run) return;
		if (this.phase === "error") this.retry();
		else if (this.phase === "playing") {
			this.wantPlay = false;
			this.audio?.pause(); // the pause event sets the phase
		} else if (this.phase === "loading") {
			this.wantPlay = false;
			this.audio?.pause();
			this.setPhase("paused");
		} else if (this.phase === "paused") {
			this.wantPlay = true;
			this.setPhase("loading");
			if (this.srcPart === this.part) this.startAudio(run); // else the pending chunk switch starts it
		}
	}

	/** Jump to a position on the whole-message timeline (seconds at 1x). Keeps playing, or stays paused. */
	seekTo(seconds: number): void {
		const run = this.run;
		if (!run?.src || !Number.isFinite(seconds)) return;
		const durations = this.durations(run.src.entry);
		const { part, offset } = locateInParts(durations, Math.max(0, seconds));
		if (this.phase === "error") {
			// a seek after a failure is also "try again", from the new place
			this.clearRetry(run);
			run.error = undefined;
			this.wantPlay = true;
			void this.playPart(run, part, offset);
			return;
		}
		if (part === this.part) {
			if (this.loadedPart === part && this.audio) this.audio.currentTime = offset;
			else this.pendingSeek = offset;
			this.dispatchEvent(new Event("time"));
			return;
		}
		void this.playPart(run, part, offset);
	}

	/** Jump back (negative) or forward by this many seconds. */
	skip(seconds: number): void {
		this.seekTo(this.position() + seconds);
	}

	/** Playback speed, pitch kept. Applies at once and to every later chunk and message. */
	setRate(rate: number): void {
		const next = validRate(rate);
		if (next === this.rate) return;
		this.rate = next;
		this.applyRate();
		this.dispatchEvent(new Event("time"));
	}

	/** Diagnostic only (sitegeist_speak): play without sound, so playback can be checked in Tom's browser silently. */
	setMuted(muted: boolean): void {
		this.element().muted = muted;
	}

	/** Null when nothing is open (idle). */
	progress(): SpeakProgress | null {
		if (!this.run) return null;
		return {
			phase: this.phase,
			position: this.position(),
			total: this.total(),
			rate: this.rate,
			buffered: this.buffered(),
			note: this.phase === "error" ? (this.run.error ?? null) : null,
		};
	}

	/** A button for this message mounted / unmounted. When the last one goes (chat switched), playback stops. */
	attach(key: string): void {
		this.attached.set(key, (this.attached.get(key) ?? 0) + 1);
	}

	detach(key: string): void {
		const n = (this.attached.get(key) ?? 1) - 1;
		if (n > 0) this.attached.set(key, n);
		else this.attached.delete(key);
		setTimeout(() => {
			if (!this.attached.has(key) && this.run?.key === key) this.stop();
		}, 500);
	}

	/** Fetch the voice list ahead of the first click (panel start). Failures are ignored here. */
	async warm(): Promise<void> {
		const { url, enabled } = this.config();
		if (!enabled) return;
		try {
			await this.voiceFor(url);
		} catch {
			/* shown on click */
		}
	}

	status(): SpeakStatus {
		const a = this.audio;
		return {
			phase: this.phase,
			message: this.run?.key ?? null,
			chunkIndex: this.trace.chunkIndex,
			chunkCount: this.trace.chunkCount,
			played: [...this.trace.played],
			fetched: [...this.trace.fetched].sort((x, y) => x - y),
			currentTime: a ? round2(a.currentTime) : 0,
			duration: a && Number.isFinite(a.duration) ? round2(a.duration) : 0,
			paused: a ? a.paused : true,
			muted: a ? a.muted : false,
			position: round2(this.position()),
			buffered: round2(this.buffered()),
			total: round2(this.total()),
			rate: this.rate,
			playbackRate: a ? a.playbackRate : this.rate,
			cachedMessages: this.entries.size,
			lastNote: this.trace.lastNote,
			lastError: this.trace.lastError,
			events: [...this.events],
		};
	}

	private setPhase(phase: SpeakPhase): void {
		this.phase = phase;
		this.dispatchEvent(new Event("change"));
	}

	/** Each chunk's length: 0 = nothing to read, real once rendered, else estimated from its text. */
	private durations(entry: Entry): number[] {
		return entry.chunks.map((chunk, i) =>
			entry.audio[i] === "skip" ? 0 : (entry.seconds[i] ?? chunk.length / ESTIMATED_CHARS_PER_SECOND),
		);
	}

	private total(): number {
		const entry = this.run?.src?.entry;
		return entry ? this.durations(entry).reduce((sum, d) => sum + d, 0) : 0;
	}

	private buffered(): number {
		const entry = this.run?.src?.entry;
		if (!entry) return 0;
		const d = this.durations(entry);
		let end = d.slice(0, this.part).reduce((sum, x) => sum + x, 0);
		for (let i = this.part; i < d.length && entry.audio[i]; i++) end += d[i] ?? 0;
		return end;
	}

	private position(): number {
		const entry = this.run?.src?.entry;
		if (!entry) return 0;
		const before = this.durations(entry)
			.slice(0, this.part)
			.reduce((sum, d) => sum + d, 0);
		return before + (this.loadedPart === this.part && this.audio ? this.audio.currentTime : this.pendingSeek);
	}

	private applyRate(): void {
		const a = this.audio;
		if (!a) return;
		a.preservesPitch = true; // faster, not higher
		a.defaultPlaybackRate = this.rate;
		a.playbackRate = this.rate;
	}

	private clearRetry(run: Run): void {
		if (run.retryTimer !== undefined) clearTimeout(run.retryTimer);
		run.retryTimer = undefined;
	}

	private async voiceFor(url: string): Promise<string> {
		const v = this.voices;
		if (!v || v.url !== url || Date.now() - v.at > VOICES_FRESH_MS) {
			try {
				this.voices = { url, names: await fetchVoices(url), at: Date.now() };
			} catch (err) {
				if (err instanceof SpeakError && err.kind === "offline") throw err; // speak is down: say so
				this.voices = { url, names: [], at: Date.now() }; // odd reply: use the default voice
			}
		}
		return pickVoice(this.agent(), this.voices?.names ?? []);
	}

	private entryFor(cacheKey: string, text: string): Entry {
		// A new message is chunked for the speed it starts at; it keeps those chunks (and their audio) at any speed.
		const entry = this.entries.get(cacheKey) ?? {
			chunks: chunkMarkdown(text, targetsForRate(this.rate)),
			audio: [],
			urls: [],
			seconds: [],
		};
		this.entries.delete(cacheKey);
		this.entries.set(cacheKey, entry); // Map order = least recently used first
		while (this.entries.size > MAX_ENTRIES) {
			const oldest = this.entries.keys().next();
			if (oldest.done) break;
			const old = this.entries.get(oldest.value);
			for (const u of old?.urls ?? []) if (u) URL.revokeObjectURL(u);
			this.entries.delete(oldest.value);
		}
		return entry;
	}

	private chunkAudio(
		entry: Entry,
		cacheKey: string,
		run: Run,
		url: string,
		voice: string,
		i: number,
	): Promise<Blob | "skip"> {
		const have = entry.audio[i];
		if (have) return Promise.resolve(have);
		if (run.failed.has(i)) return Promise.reject(run.failed.get(i));
		const k = `${cacheKey}#${i}`;
		const pending = this.inflight.get(k);
		if (pending) return pending;
		const p = synthesize(url, entry.chunks[i] ?? "", voice)
			.then(
				(clip): Blob => {
					entry.audio[i] = clip.blob;
					if (clip.seconds !== null) entry.seconds[i] = clip.seconds;
					if (this.run === run) {
						this.trace.fetched.push(i);
						this.dispatchEvent(new Event("time")); // the timeline now has this clip's real length
					}
					return clip.blob;
				},
				(err: unknown): "skip" => {
					if (err instanceof SpeakError && err.kind === "empty") {
						entry.audio[i] = "skip";
						if (this.run === run) this.dispatchEvent(new Event("time"));
						return "skip";
					}
					run.failed.set(i, err);
					throw err;
				},
			)
			.finally(() => this.inflight.delete(k));
		this.inflight.set(k, p);
		return p;
	}

	/**
	 * Keep speak busy until the whole message is rendered: one request at a time (speak renders one at a time), always
	 * for the first chunk not yet rendered at or after the one the player is on, so a seek moves where it carries on.
	 * Before 2026-11-14 only the next two chunks were requested, when a chunk started playing; Tom heard "forty seconds
	 * and then stops to load for like a minute". A failed chunk stops the pump (the play loop shows the failure when it
	 * gets there); a stopped run starts no new request. Cached and in-flight chunks are not requested again.
	 */
	private pump(run: Run): void {
		if (run.pumping) return;
		const src = run.src;
		if (!src || this.run !== run) return;
		const { entry, cacheKey, url, voice } = src;
		let next = -1;
		for (let i = Math.max(0, this.part); i < entry.chunks.length; i++) {
			if (!entry.audio[i]) {
				next = i;
				break;
			}
		}
		if (next < 0 || run.failed.has(next)) return;
		run.pumping = true;
		this.chunkAudio(entry, cacheKey, run, url, voice, next).then(
			() => {
				run.pumping = false;
				this.pump(run);
			},
			() => {
				run.pumping = false;
			},
		);
	}

	/** The one audio element, with its listeners. They act on whatever run is current. */
	private element(): HTMLAudioElement {
		if (this.audio) return this.audio;
		const audio = new Audio();
		this.audio = audio;
		for (const type of [
			"loadstart",
			"loadedmetadata",
			"play",
			"playing",
			"pause",
			"seeked",
			"ended",
			"error",
			"abort",
		]) {
			audio.addEventListener(type, () => {
				this.events.push(`${type} ${this.part} @${audio.currentTime.toFixed(2)}`);
				if (this.events.length > 30) this.events.shift();
			});
		}
		audio.addEventListener("loadedmetadata", () => {
			const run = this.run;
			if (!run?.src || this.srcPart !== this.part) return;
			const seconds = run.src.entry.seconds;
			if (Number.isFinite(audio.duration) && seconds[this.part] === undefined) seconds[this.part] = audio.duration;
			if (this.pendingSeek > 0) {
				const end = Number.isFinite(audio.duration) ? Math.max(0, audio.duration - 0.25) : this.pendingSeek;
				audio.currentTime = Math.min(this.pendingSeek, end);
			}
			this.pendingSeek = 0;
			this.loadedPart = this.part;
			this.applyRate(); // loading a new source resets playbackRate to the default
			this.dispatchEvent(new Event("time"));
		});
		audio.addEventListener("timeupdate", () => {
			if (this.run) this.dispatchEvent(new Event("time"));
		});
		audio.addEventListener("playing", () => {
			const run = this.run;
			if (!run) return;
			this.switching = false;
			run.retries = 0;
			if (this.startedPart !== this.part) {
				this.startedPart = this.part;
				this.trace.played.push(this.part);
				run.playedAny = true;
			}
			this.setPhase("playing");
		});
		audio.addEventListener("pause", () => {
			if (!this.run || this.switching || audio.ended || this.phase === "error") return;
			this.setPhase("paused");
		});
		audio.addEventListener("ended", () => {
			const run = this.run;
			if (run) void this.playPart(run, this.part + 1, 0);
		});
		audio.addEventListener("error", () => {
			const run = this.run;
			if (run && this.srcPart === this.part) {
				const detail = `${audio.error?.code ?? "?"} ${audio.error?.message ?? ""}`.trim().slice(0, 160);
				this.fail(run, new SpeakError(0, "error", `playback failed (media error ${detail})`));
			}
		});
		return audio;
	}

	private startAudio(run: Run): void {
		this.element()
			.play()
			.catch((err: unknown) => {
				if (this.run !== run) return;
				const name = err instanceof DOMException ? err.name : "";
				if (name === "AbortError") return; // interrupted by a pause or a chunk switch: not a failure
				this.fail(
					run,
					new SpeakError(
						0,
						"error",
						name === "NotAllowedError" ? "autoplay blocked" : `playback failed (play: ${name || "error"})`,
					),
				);
			});
	}

	/**
	 * Switch to a chunk and start it at `offset` (or leave it paused there). The current audio is silenced at once;
	 * the new chunk may still have to render. Chunks with nothing to read are passed over. Past the last chunk the
	 * message is finished.
	 */
	private async playPart(run: Run, part: number, offset: number): Promise<void> {
		const src = run.src;
		if (!src || this.run !== run) return;
		const seq = ++this.switchSeq;
		this.switching = true;
		this.audio?.pause();
		this.srcPart = -1;
		this.loadedPart = -1;
		this.startedPart = -1;
		let got: Blob | "skip" = "skip";
		let i = part;
		let at = offset;
		for (; ; i++, at = 0) {
			if (i >= src.entry.chunks.length) {
				if (run.playedAny) this.stop();
				else this.fail(run, new SpeakError(422, "empty", "nothing to read"));
				return;
			}
			this.part = i;
			this.pendingSeek = at;
			this.pump(run);
			if (!src.entry.audio[i]) this.setPhase(this.wantPlay ? "loading" : "paused");
			this.dispatchEvent(new Event("time"));
			try {
				got = await this.chunkAudio(src.entry, src.cacheKey, run, src.url, src.voice, i);
			} catch (err) {
				if (this.run === run && seq === this.switchSeq) this.fail(run, err);
				return;
			}
			if (this.run !== run || seq !== this.switchSeq) return; // stopped, or a later seek took over
			if (got !== "skip") break;
		}
		this.pump(run);
		const url = src.entry.urls[i] ?? URL.createObjectURL(got);
		src.entry.urls[i] = url;
		const audio = this.element();
		audio.src = url;
		this.srcPart = i;
		this.trace.chunkIndex = i;
		this.applyRate();
		// Between two rendered chunks the phase stays "playing": no spinner flash at every chunk boundary.
		if (this.wantPlay) this.startAudio(run);
		else this.setPhase("paused");
	}

	/**
	 * Something went wrong: the run stays open in phase "error" (the bar stays up), at the position it reached, and
	 * waits for Try again. When speak gave no answer at all, it tries again by itself (RETRY_DELAYS_MS).
	 */
	private fail(run: Run, err: unknown): void {
		if (this.run !== run) return; // stopped, or another message started
		const e = err instanceof SpeakError ? err : new SpeakError(0, "error", err instanceof Error ? err.name : "error");
		console.warn("[speak] failed:", e.status, e.kind, e.message);
		this.pendingSeek = this.loadedPart === this.part && this.audio ? this.audio.currentTime : this.pendingSeek;
		this.switchSeq++; // an older chunk switch still waiting gives way
		this.switching = false;
		this.srcPart = -1;
		this.loadedPart = -1;
		this.startedPart = -1;
		this.audio?.pause();
		run.failed.clear(); // Try again asks speak again
		run.pumping = false;
		this.clearRetry(run);
		const auto = e.kind === "offline" && run.retries < RETRY_DELAYS_MS.length;
		const base = e.message === "autoplay blocked" ? "click play (autoplay blocked)" : errorNote(e);
		run.error = auto ? `${base} · trying again` : base;
		this.trace.lastError = `${e.status} ${e.kind}: ${e.message}`;
		this.trace.lastNote = run.error;
		if (auto) {
			const delay = RETRY_DELAYS_MS[run.retries] ?? 0;
			run.retries++;
			run.retryTimer = setTimeout(() => {
				run.retryTimer = undefined;
				if (this.run === run && this.phase === "error") this.retry();
			}, delay);
		}
		this.setPhase("error");
	}

	/** retries: carried over when an automatic retry has to start over (the voice list failed). */
	private async start(text: string, key: string, retries = 0): Promise<void> {
		this.stop();
		const run: Run = {
			id: ++this.runSeq,
			key,
			text,
			failed: new Map(),
			src: undefined,
			playedAny: false,
			pumping: false,
			error: undefined,
			retries,
			retryTimer: undefined,
		};
		this.run = run;
		this.trace = { chunkIndex: -1, chunkCount: 0, played: [], fetched: [], lastNote: null, lastError: null };
		this.part = 0;
		this.pendingSeek = 0;
		this.wantPlay = true;
		this.srcPart = -1;
		this.loadedPart = -1;
		this.startedPart = -1;
		this.setPhase("loading");
		try {
			const { url } = this.config();
			const voice = await this.voiceFor(url);
			if (this.run !== run) return;
			const cacheKey = `${voice}\u0000${key}`;
			const entry = this.entryFor(cacheKey, text);
			run.src = { entry, cacheKey, url, voice };
			this.trace.chunkCount = entry.chunks.length;
			this.trace.fetched = entry.audio.flatMap((a, n) => (a ? [n] : []));
			await this.playPart(run, 0, 0);
		} catch (err) {
			this.fail(run, err);
		}
	}
}
