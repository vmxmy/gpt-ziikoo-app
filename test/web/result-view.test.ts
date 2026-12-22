import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Protocol } from "../../src/shared/protocols.ts";
import type { ProbeResponse, QuestionListItem } from "../../src/shared/types.ts";
import { Results } from "../../src/web/result-view.tsx";
import type { Attempt, RunSnapshot } from "../../src/web/runner.ts";

const okResponse = (correct: boolean): ProbeResponse => ({
	ok: true,
	questionVersion: 1,
	correct,
	note: correct ? "ok" : "NO",
	reasoningTokens: null,
	outputTokens: 20,
	idShape: "other",
	answer: correct ? "YES" : "NO",
	streamed: true,
	ttfbMs: 100,
	ttftMs: 200,
	totalMs: 900,
	promptTokens: 30,
	cachedTokens: null,
});

const call = (protocol: Protocol, stage: number, seq: number, correct = true): Attempt => ({
	question: "thibault",
	protocol,
	runId: "r1",
	stage,
	seq,
	attempt: 1,
	done: true,
	response: okResponse(correct),
});

const question: QuestionListItem = {
	id: "thibault",
	version: 1,
	status: "active",
	title: "T",
	measures: "m",
	kind: "knowledge",
	expectedLabel: "YES",
	calibratedModels: [],
	failureHint: "",
	prompt: "p",
};

const stageHtml = (html: string, n: number): string => new RegExp(`data-testid="stage-${n}".*?</li>`, "s").exec(html)?.[0] ?? "";

describe("Results", () => {
	it("counts only the chosen protocol in stage 1 while keeping both race dots", () => {
		const attempts = [call("responses", 1, 1), call("chat", 1, 1), ...[1, 2, 3, 4, 5].map((seq) => call("responses", 2, seq))];
		const run: RunSnapshot = {
			runId: "r1",
			race: ["responses", "chat"],
			protocol: "responses",
			attempts,
			stop: null,
			cancelled: false,
			finished: true,
		};

		const html = renderToStaticMarkup(createElement(Results, { run, running: false, questions: [question], seed: 1, onRerun: () => {} }));

		expect(stageHtml(html, 1).match(/data-testid="call-dot"/g)?.length).toBe(2);
		expect(stageHtml(html, 1)).toContain("答对 1<");
		expect(stageHtml(html, 2)).toContain("答对 5<");
	});

	it("shows zero correct in stage 1 when only the unchosen race protocol succeeded", () => {
		const run: RunSnapshot = {
			runId: "r1",
			race: ["responses", "chat"],
			protocol: "responses",
			attempts: [call("responses", 1, 1, false), call("chat", 1, 1, true)],
			stop: null,
			cancelled: false,
			finished: true,
		};

		const html = renderToStaticMarkup(createElement(Results, { run, running: false, questions: [question], seed: 1, onRerun: () => {} }));
		const s1 = stageHtml(html, 1);

		expect(s1.match(/data-testid="call-dot"/g)?.length).toBe(2);
		expect(s1).toContain('data-state="wrong"');
		expect(s1).toContain('data-state="ok"');
		expect(s1).toContain("答对 0<");
	});
});
