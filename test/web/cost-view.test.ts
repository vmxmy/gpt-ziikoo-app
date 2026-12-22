import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const scenario = vi.hoisted(() => ({ exp: 0.33 }));

vi.mock("../../src/web/cost.ts", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../src/web/cost.ts")>();
	return {
		...real,
		get DEFAULT_SCENARIO() {
			return { ...real.DEFAULT_SCENARIO, exp: { multiplier: 0.1, hitRate: scenario.exp } };
		},
	};
});

import { calc, DEFAULT_SCENARIO } from "../../src/web/cost.ts";
import { CostView } from "../../src/web/cost-view.tsx";

const conclusion = () => /data-testid="cost-conclusion">([^<]*)</.exec(renderToStaticMarkup(createElement(CostView)))?.[1] ?? "";

describe("CostView conclusion", () => {
	it("writes 不到 1% when a dearer bill rounds to 0%, and keeps integer percentages above that", () => {
		scenario.exp = 0.33;
		expect(calc(DEFAULT_SCENARIO).ratio).toBeGreaterThan(1);
		expect(calc(DEFAULT_SCENARIO).ratio).toBeLessThan(1.005);
		expect(conclusion()).not.toContain("贵 0%");
		expect(conclusion()).toContain("最终比对照贵不到 1%。");

		scenario.exp = 0.2;
		expect(conclusion()).toMatch(/最终比对照贵 [1-9]\d*%。$/);
	});

	it("keeps the cheaper conclusion branch unchanged", () => {
		scenario.exp = 0.82;
		expect(calc(DEFAULT_SCENARIO).ratio).toBeLessThan(1);
		expect(conclusion()).toContain("吃掉了 24% 的折扣。缓存命中率再降到 33% 以下就会反超。");
	});
});
