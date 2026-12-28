// Voice mode's own pieces without a server: the person's room name and the commands the bridge passes, the service's
// `/voices` read, a choice against the service's offer, the prompt section a person's switch turns on (its language),
// and the microphone's refusals in words.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isCommand, roomOf } from "../bridge.ts";
import { languagesOf, resolved } from "../choice.ts";
import { downloadOf } from "../executables.ts";
import { executableName } from "../own-process.ts";
import { setupOf, voicesOf, whereOf } from "../speech.ts";
import { microphoneError } from "../voice/engine.ts";
import { Interruption, isEcho } from "../voice/interruption.ts";
import { setVoice, VOICE_PROMPT, voicePrompt, voiceSection } from "../worker.ts";
import { FAKE_VOICES } from "./fake-speech.ts";

describe("the bridge", () => {
	it("gives each person a room of their own per conversation, in the service's pattern", () => {
		const a = roomOf("s-1", "1", "ann");
		assert.match(a, /^p2-[A-Za-z0-9_-]{3,160}$/);
		assert.equal(a, roomOf("s-1", "1", "ann"));
		assert.notEqual(a, roomOf("s-1", "1", "leo"));
		assert.notEqual(a, roomOf("s-1", "2", "ann"));
	});

	it("passes the room's commands only, a sentence no longer than the service takes", () => {
		for (const command of [
			{ type: "reset" },
			{ type: "vad", silence: 0.8 },
			{ type: "config", voice: "supertonic-F1", speed: 1 },
			{ type: "speak", id: "a-0", text: "Hello." },
			{ type: "cancel" },
		])
			assert.ok(isCommand(JSON.stringify(command)), command.type);
		assert.equal(isCommand(JSON.stringify({ type: "speak", id: "a-0", text: "x".repeat(2001) })), false);
		assert.equal(isCommand(JSON.stringify({ type: "join" })), false);
		assert.equal(isCommand("not json"), false);
		assert.equal(isCommand("null"), false);
	});
});

describe("the service's voices", () => {
	it("reads /voices, and nothing of another shape", () => {
		const voices = voicesOf(FAKE_VOICES);
		assert.deepEqual(
			voices?.voices.map((voice) => voice.id),
			["supertonic-F1", "supertonic-M1"],
		);
		assert.equal(voices?.languages.length, 2);
		assert.deepEqual([voices?.defaultVoice, voices?.defaultLanguage], ["supertonic-F1", "en"]);
		for (const other of [null, { nothing: true }, { engines: [] }, { engines: [{ voices: [] }], default: {} }])
			assert.equal(voicesOf(other), null);
	});

	it("resolves a choice against the offer: the server's default for none and for what it doesn't have", () => {
		const voices = voicesOf(FAKE_VOICES);
		const byDefault = { voice: "supertonic-F1", speed: 1.05, language: "en" };
		assert.deepEqual(resolved(voices, null), byDefault);
		const chosen = { engine: "supertonic", voice: "supertonic-M1", speed: 1.2, language: "de" };
		assert.deepEqual(resolved(voices, chosen), { voice: "supertonic-M1", speed: 1.2, language: "de" });
		// Saved when the speech service had Kokoro and Pocket: the default voice, the speed and the language kept.
		for (const [engine, voice] of [
			["kokoro", "kokoro-af_heart"],
			["pocket", "pocket-alba"],
		] as const)
			assert.deepEqual(resolved(voices, { engine, voice, speed: 1.2, language: "de" }), {
				...byDefault,
				speed: 1.2,
				language: "de",
			});
		assert.equal(resolved(voices, { ...chosen, language: "xx" }).language, "en");
		assert.deepEqual(resolved(null, chosen), { voice: "supertonic-M1", speed: 1.2, language: "de" });
		assert.deepEqual(
			languagesOf(voices).map((language) => language.id),
			["en", "de"],
		);
	});
});

describe("the prompt section", () => {
	it("is on while anyone's voice mode is on in the conversation, in the language of the last to switch on", () => {
		assert.equal(voiceSection("7"), undefined);
		setVoice("7", "person:ann", true, "en");
		assert.equal(voiceSection("7"), VOICE_PROMPT);
		assert.equal(voiceSection("8"), undefined, "another conversation");
		setVoice("7", "person:leo", true, "de");
		assert.match(voiceSection("7") ?? "", /Speak German: reply in German/);
		setVoice("7", "person:leo", false);
		assert.equal(voiceSection("7"), VOICE_PROMPT);
		setVoice("7", "person:ann", false);
		assert.equal(voiceSection("7"), undefined);
		assert.equal(voicePrompt("en-GB"), VOICE_PROMPT);
		assert.equal(voicePrompt(undefined), VOICE_PROMPT);
	});
});

describe("the microphone's refusals", () => {
	it("says what to do", () => {
		const denied = new Error("Permission denied");
		denied.name = "NotAllowedError";
		assert.match(microphoneError(denied), /allow it for this site/);
		const busy = new Error("busy");
		busy.name = "NotReadableError";
		assert.match(microphoneError(busy), /in use/);
	});
});

describe("the agent's echo", () => {
	const said = [
		"Okay, I'll stay quiet until there's news.",
		"The voice subagent is still publishing. I'll tell you when the voice subagent's report comes.",
	];

	it("takes the agent's speech heard back for its echo, as recognition hears it", () => {
		assert.ok(isEcho("Okay, I'll stay quiet until there's news.", said));
		// Recognition splits a compound and misses a word.
		assert.ok(isEcho("voice sub agents report.", said));
		assert.ok(isEcho("The voice sub agent is still public.", said));
	});

	it("keeps the speaker's own words, and short replies even in the agent's words", () => {
		assert.equal(isEcho("No, publish it to my account instead.", said), false);
		assert.equal(isEcho("okay stop", said), false);
		assert.equal(isEcho("Stay quiet", said), false);
	});

	it("drops an echo whose transcript arrives just after the speech ended, and one that overlapped it", () => {
		let now = 0;
		let speaking = true;
		let echoing = true;
		const did: string[] = [];
		const interruption = new Interruption({
			state: () => ({ busy: true, speaking, echoing, chatMode: false, agentName: undefined, said: () => said }),
			cutSpeech: () => did.push("cut"),
			stopRun: () => did.push("stop"),
			dropStream: () => {},
			log: () => {},
			now: () => now,
		});
		// It starts while the agent speaks; its final comes after the speech stopped, within the tail.
		interruption.speechStart();
		speaking = false;
		now = 1000;
		assert.deepEqual(interruption.final("The voice sub agent is still public."), { text: undefined, stopped: false });
		// Long after: an utterance that never overlapped the speech is the person's, whatever its words.
		echoing = false;
		interruption.speechStart();
		assert.equal(
			interruption.final("Okay, I'll stay quiet until there's news.").text,
			"Okay, I'll stay quiet until there's news.",
		);
		// Only the person's message stopped the run (as any message while the agent works); the echo did nothing.
		assert.deepEqual(did, ["stop"]);
	});
});

describe("the agent's speech on speakers", () => {
	const said = ["Good evening, Pankaj.", "What moved today?"];
	const open = () => {
		const now = { speaking: true, aloud: true };
		const did: string[] = [];
		const interruption = new Interruption({
			state: () => ({ ...now, busy: false, echoing: true, chatMode: false, agentName: undefined, said: () => said }),
			cutSpeech: () => did.push("cut"),
			stopRun: () => did.push("stop"),
			dropStream: () => did.push("drop"),
			log: () => {},
		});
		return { now, did, interruption };
	};
	const NOTHING = { text: undefined, stopped: false };

	it("never answers itself: neither a fragment of its words nor what recognition made of them", () => {
		for (const heard of ["Good evening.", "Could even bank a", "What moved two days ago in the bank?"]) {
			const { did, interruption } = open();
			interruption.trigger();
			interruption.speechStart();
			interruption.interim(heard);
			interruption.speechEnd();
			assert.deepEqual(interruption.final(heard), NOTHING, heard);
			assert.deepEqual(did, ["drop"], heard);
		}
	});

	it("still stops at a stop, sent as one", () => {
		const { did, interruption } = open();
		interruption.trigger();
		interruption.speechStart();
		interruption.interim("Stop.");
		assert.deepEqual(did, ["cut"]);
		assert.equal(interruption.agentSilent(), false, "the stop's own utterance goes on");
		assert.equal(interruption.final("Stop.").text, "Stop.");
	});

	it("takes the answer given right after its speech, whose echo was still open", () => {
		const { now, did, interruption } = open();
		interruption.trigger();
		interruption.speechStart();
		now.speaking = now.aloud = false;
		assert.equal(interruption.agentSilent(), true);
		assert.deepEqual(did, ["drop"]);
		interruption.speechStart();
		assert.equal(interruption.final("Good evening.").text, "Good evening.");
	});

	it("drops a final still on its way when the speech ends", () => {
		const { now, interruption } = open();
		interruption.speechStart();
		interruption.speechEnd();
		now.speaking = now.aloud = false;
		assert.equal(interruption.agentSilent(), false);
		interruption.speechStart();
		assert.deepEqual(interruption.final("Good evening."), NOTHING);
		assert.equal(interruption.final("The proposal moved.").text, "The proposal moved.");
	});

	it("keeps the next sentence when an ended echo and an open one go together", () => {
		const { now, interruption } = open();
		interruption.speechStart();
		interruption.speechEnd();
		interruption.speechStart();
		now.speaking = now.aloud = false;
		// The room forgets both: neither gets a final.
		assert.equal(interruption.agentSilent(), true);
		interruption.speechStart();
		assert.equal(interruption.final("The proposal moved.").text, "The proposal moved.");
	});

	it("lets any words interrupt with headphones", () => {
		const { now, did, interruption } = open();
		now.aloud = false;
		interruption.trigger();
		interruption.speechStart();
		interruption.interim("Wait, not that");
		assert.deepEqual(did, ["cut"]);
		assert.equal(interruption.final("Wait, not that").text, "Wait, not that");
	});
});

describe("the speech server's files a source install fetches", () => {
	it("are named for every system, each at a commit, by length and sha256", () => {
		const systems = ["linux", "darwin", "win32"].flatMap((platform) =>
			["x64", "arm64"].map((arch) => executableName(platform, arch)!),
		);
		for (const name of systems) {
			const { url, size, sha256 } = downloadOf(name)!;
			assert.match(
				url,
				/^https:\/\/raw\.githubusercontent\.com\/badlogic\/pi-roam-voice\/[0-9a-f]{40}\/bin\/pi-speech-/,
			);
			assert.ok(url.endsWith(name) && size > 1e6, name);
			assert.match(sha256, /^[0-9a-f]{64}$/);
		}
		assert.equal(downloadOf("pi-speech-plan9-x64"), undefined);
	});
});

describe("how far voice mode is set up", () => {
	const off = { supported: true, phase: "off", done: 0, total: 0, problem: null } as const;

	it("runs where it was chosen; else here, unless an address was set before", () => {
		const url = [{ url: "https://voice.example.com" }];
		assert.deepEqual(whereOf([], [], [], true), { own: true, asked: false });
		assert.deepEqual(whereOf([], [], [], false), { own: false, asked: false });
		assert.deepEqual(whereOf([], [], url, true), { own: false, asked: false });
		assert.deepEqual(whereOf([{ on: false }], [{ here: true }], url, true), { own: true, asked: false });
		// It ran here before the licence was asked for.
		assert.deepEqual(whereOf([{ on: true }], [], url, true), { own: true, asked: true });
	});

	it("goes from unasked over the download to ready", () => {
		const here = { own: true, asked: true };
		const state = (...args: Parameters<typeof setupOf>) => setupOf(...args).state;
		assert.equal(state({ own: true, asked: false }, off, false), "unasked");
		assert.equal(state(here, off, false), "starting");
		assert.deepEqual(setupOf(here, { ...off, phase: "downloading", done: 366e6, total: 1070e6 }, false), {
			state: "downloading",
			percent: 34,
			total: 1070e6,
			problem: null,
		});
		assert.equal(setupOf(here, { ...off, phase: "downloading" }, false).percent, 0);
		assert.equal(
			setupOf(here, { ...off, phase: "failed", problem: "no space left" }, false).problem,
			"no space left",
		);
		assert.equal(state(here, { ...off, phase: "ready" }, true), "ready");
		assert.equal(state({ own: false, asked: false }, off, false), "elsewhere");
	});
});
