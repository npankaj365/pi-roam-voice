// When the person talking interrupts the agent: only once the speech service heard real words. The barge-in
// detector (barge-in.ts) and the service's VAD may both take noise (windshield wipers, a door) for speech, so neither
// stops anything on its own:
//
// - A barge-in trigger while the agent's speech plays only opens a candidate: the microphone (from a second before)
//   streams to the room while the agent goes on speaking. No `speech_start` from the room within CANDIDATE_START_MS:
//   the candidate is dropped (`dropStream`) and the microphone goes back to being buffered.
// - Words decide: the first interim (or final) transcript with a real word (not empty, not a filler such as "um", not
//   the agent's own words picked up from the speaker: mostly its words, heard while it spoke or within ECHO_TAIL_MS after,
//   or in an utterance that overlapped its speech) interrupts at once: the agent's speech is cut and its run is
//   stopped, as the Stop button would (in chat mode only when the words are for the agent, or a stop command; there
//   people talking with each other cut the agent's speech, never its work). This holds while the agent only works
//   too: the speaker no longer waits for the end of the utterance.
// - A final without such words is dropped: never sent as a message, and nothing was interrupted.
// - Utterances overlap on the wire: the next one's `speech_start` often arrives before the previous one's final (its
//   decode takes a moment; the service also splits speech at 30 s). So the state is kept per utterance, in order: a
//   final belongs to the oldest open one, interim transcripts to the newest. A final whose next utterance has already
//   started is held and sent joined with it: one dictation is one message, never stopping the run of its own first
//   half.
//
// - On speakers, what is heard while the agent's speech plays is taken for that speech unless it is a stop command:
//   Safari's echo canceller lets bursts of it through, and recognition hears them as a word or two (too short for
//   `isEcho`) or as other words. Such an utterance ends with the speech, so an answer given right after starts afresh.
//   With headphones there is no echo, and any words interrupt.
//
// A service without interim transcripts interrupts at the final (after the utterance), by the same rule.
import { isStopCommand } from "./speech-text.ts";
import { voiceMessage } from "./transcripts.ts";

/** What the engine knows when words arrive. */
export type InterruptionState = {
	/** The agent works (its run is live). */
	busy: boolean;
	/** The agent's speech is asked for or plays. */
	speaking: boolean;
	/**
	 * The agent's speech plays, or stopped a moment ago (`ECHO_TAIL_MS`): what the microphone hears may still be it (the
	 * room decodes an utterance after it ended).
	 */
	echoing?: boolean;
	/** The agent's speech plays through speakers now (or an output not known to be headphones). */
	aloud?: boolean;
	chatMode: boolean;
	agentName: string | undefined;
	/** What the agent said lately (its latest answers' text), to tell an echo from the speaker's words. */
	said: () => readonly string[];
};

export type InterruptionDeps = {
	state: () => InterruptionState;
	/** Cuts the agent's speech (for the room) and never reads the rest of the answers known so far. */
	cutSpeech: () => void;
	/** Stops the run (`PendingTranscripts.stopping`: sends wait for it, withdrawn messages go with the next one). */
	stopRun: () => void;
	/** Ends the candidate's stream: back to buffering, the room's VAD reset. */
	dropStream: () => void;
	log: (message: string) => void;
	now?: () => number;
};

/** How long a barge-in candidate may stream before the room reports speech; past it, it was noise. */
export const CANDIDATE_START_MS = 1500;

/** Words that are no message: hesitation and backchannel sounds, as Parakeet writes them for noise or breath. */
const FILLERS = new Set([
	"uh",
	"uhm",
	"um",
	"umm",
	"hm",
	"hmm",
	"mm",
	"mmm",
	"mhm",
	"mm-hmm",
	"uh-huh",
	"ah",
	"oh",
	"eh",
	"er",
	"erm",
	"huh",
	"ha",
]);

const wordsOf = (text: string): string[] =>
	(text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).filter((word) => !FILLERS.has(word));

/** Whether a transcript holds a real word: one that is no filler, and longer than a letter unless it is a number. */
export function meaningful(text: string): boolean {
	return wordsOf(text).some((word) => word.length > 1 || /\p{N}/u.test(word));
}

/** How long after the agent's speech stopped what the microphone heard may still be its echo. */
export const ECHO_TAIL_MS = 3000;

/** The share of an utterance's words the agent said that makes it the agent's echo. */
const ECHO_SHARE = 0.7;

/** A word as compared for echoes: no possessive, no plural `s`. */
const stem = (word: string): string => word.replace(/['’]s$/, "").replace(/(?<=\p{L}{3})s$/u, "");

/**
 * Whether `text` is the agent's speech heard back through the speaker: three words or more, most of them (70 %) among
 * the words the agent said, as speech recognition hears speech synthesis ("sub agents" for "subagent", "public" for a
 * word it missed). Shorter replies ("yes", "no, stop") are the speaker's, even when the agent used them.
 */
export function isEcho(text: string, said: readonly string[]): boolean {
	const words = wordsOf(text).map(stem);
	if (words.length < 3) return false;
	const known = new Set(said.flatMap(wordsOf).map(stem));
	const matched = new Set<number>();
	for (const [index, word] of words.entries()) {
		if (known.has(word)) matched.add(index);
		// A compound the recognizer split ("sub agent" for "subagent").
		const next = words[index + 1];
		if (next !== undefined && known.has(stem(`${word}${next}`))) {
			matched.add(index);
			matched.add(index + 1);
		}
	}
	return matched.size >= Math.ceil(words.length * ECHO_SHARE);
}

/** One utterance the room reported (`speech_start`) and has not finished (`final`): what it did already, once each. */
type Utterance = {
	candidate: boolean;
	cut: boolean;
	stopped: boolean;
	overlapped: boolean;
	/** It began while the agent's speech played on speakers: only a stop command counts. */
	aloud: boolean;
	/** The room heard its end; its final is on the way. */
	ended: boolean;
};

export class Interruption {
	readonly #deps: InterruptionDeps;
	/** A barge-in trigger the room has not reported speech for yet: when it fired. */
	#candidate: { at: number; aloud: boolean } | undefined;
	/** Utterances started and not yet final, oldest first. */
	readonly #utterances: Utterance[] = [];
	/** Finals held for the utterance that followed them without a pause (with whether they stopped the run). */
	readonly #held: string[] = [];
	#heldStopped = false;

	constructor(deps: InterruptionDeps) {
		this.#deps = deps;
	}

	/** A candidate streams and waits for the room to hear speech: the microphone keeps streaming while the agent speaks. */
	get pending(): boolean {
		return this.#candidate !== undefined;
	}

	/** The barge-in detector fired: its stream starts, nothing is interrupted yet. */
	trigger(): void {
		if (this.#candidate) return;
		this.#candidate = { at: this.#now(), aloud: this.#deps.state().aloud === true };
		this.#deps.log("barge-in candidate: streaming, waiting for words");
	}

	/** The room heard speech start: a new utterance (the candidate's, if one waits). */
	speechStart(): void {
		const state = this.#deps.state();
		this.#utterances.push({
			candidate: this.#candidate !== undefined,
			cut: false,
			stopped: false,
			// It began while the agent's speech played (or its echo could still be in the room).
			overlapped: state.speaking || state.echoing === true,
			aloud: state.aloud === true || this.#candidate?.aloud === true,
			ended: false,
		});
		this.#candidate = undefined;
	}

	/** The room heard the end of the utterance in progress. */
	speechEnd(): void {
		const current = this.#utterances.find(({ ended }) => !ended);
		if (current) current.ended = true;
	}

	/**
	 * The agent's speech stopped playing: an utterance it was heard in ends with it. Answers whether one was in progress
	 * (the stream was dropped).
	 */
	agentSilent(): boolean {
		const all = this.#utterances;
		// A stop on its way is the person's: it goes on.
		if (all.some(({ cut, stopped }) => cut || stopped)) return false;
		if (this.#candidate?.aloud !== true && !all.some(({ aloud, ended }) => aloud && !ended)) return false;
		// Also those that ended: the room forgets their finals with the stream.
		all.splice(0, all.length, ...all.filter(({ aloud }) => !aloud));
		this.#candidate = undefined;
		this.#deps.log("the agent's speech ended: what was heard with it is dropped");
		this.#deps.dropStream();
		return true;
	}

	/** Called with each microphone frame: a candidate the room never heard as speech is dropped. */
	tick(): void {
		const candidate = this.#candidate;
		if (!candidate || this.#now() - candidate.at < CANDIDATE_START_MS) return;
		this.#candidate = undefined;
		this.#drop("no speech heard");
	}

	/** An interim transcript of the utterance in progress. */
	interim(text: string): void {
		const current = this.#utterances.at(-1);
		if (current === undefined) return;
		const state = this.#deps.state();
		current.overlapped ||= state.speaking || state.echoing === true;
		this.#consider(text, current);
	}

	/**
	 * The oldest open utterance's final transcript. `text`: what to send now, if anything (words, not the agent's own
	 * heard back; with the finals held for it); `stopped`: whether those utterances stopped the run. It interrupts first
	 * if its interim transcripts did not. Held when the next utterance already started.
	 */
	final(text: string): { text: string | undefined; stopped: boolean } {
		const utterance = this.#utterances.shift() ?? {
			candidate: false,
			cut: false,
			stopped: false,
			overlapped: false,
			aloud: false,
			ended: true,
		};
		const words = meaningful(text) && (utterance.cut || utterance.stopped || !this.#echo(text, utterance));
		if (words) this.#consider(text, utterance);
		else if (utterance.candidate) this.#drop(text.trim() ? "no words, or the agent's own" : "nothing recognized");
		else if (text.trim()) this.#deps.log(`final dropped: no words (${text.trim().length} chars)`);
		if (words) {
			this.#held.push(text);
			this.#heldStopped ||= utterance.stopped;
		}
		// Still talking: what was said goes with what follows.
		if (this.#utterances.length > 0) {
			if (words) this.#deps.log("final held: the next utterance already started");
			return { text: undefined, stopped: false };
		}
		return this.#release();
	}

	/**
	 * Forgets the utterances in progress (the room's connection ended, the microphone was muted); held finals are
	 * returned to be sent.
	 */
	reset(): { text: string | undefined; stopped: boolean } {
		this.#candidate = undefined;
		this.#utterances.length = 0;
		return this.#release();
	}

	#release(): { text: string | undefined; stopped: boolean } {
		const text = this.#held.length > 0 ? this.#held.splice(0).join(" ") : undefined;
		const stopped = this.#heldStopped;
		this.#heldStopped = false;
		return { text, stopped };
	}

	#consider(text: string, utterance: Utterance): void {
		if (!meaningful(text) || (!utterance.cut && !utterance.stopped && this.#echo(text, utterance))) return;
		const state = this.#deps.state();
		const addressed = voiceMessage(text, state.chatMode, state.agentName).interrupts || isStopCommand(text);
		const cut = state.speaking && !utterance.cut;
		const stop = state.busy && addressed && !utterance.stopped && !this.#heldStopped;
		if (!cut && !stop) return;
		utterance.cut ||= cut;
		utterance.stopped ||= stop;
		this.#deps.log(
			`interrupted by speech: ${[cut && "speech cut", stop && "run stopped"].filter(Boolean).join(", ")}`,
		);
		if (cut) this.#deps.cutSpeech();
		if (stop) this.#deps.stopRun();
	}

	/**
	 * Words heard while the agent speaks or a moment after (or in an utterance that overlapped its speech, or from a
	 * barge-in candidate) that are mostly the agent's own; on speakers, any words heard over its speech but a stop.
	 */
	#echo(text: string, utterance: Utterance): boolean {
		if (utterance.aloud) return !isStopCommand(text);
		const state = this.#deps.state();
		const near = state.speaking || state.echoing === true || utterance.candidate || utterance.overlapped;
		return near && isEcho(text, state.said());
	}

	#drop(reason: string): void {
		this.#deps.log(`barge-in candidate dropped (${reason}); the agent goes on`);
		// An utterance in progress (or a new candidate) keeps the stream and the room's VAD.
		if (this.#utterances.length === 0 && !this.#candidate) this.#deps.dropStream();
	}

	#now(): number {
		return this.#deps.now?.() ?? Date.now();
	}
}
