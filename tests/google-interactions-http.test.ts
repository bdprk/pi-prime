import assert from "node:assert/strict";
import test from "node:test";
import { getModel } from "@earendil-works/pi-ai/compat";
import { requestHeaders } from "../src/google-interactions/http.ts";

test("removing the API key header requires another authentication header", () => {
	const model = getModel("google", "gemini-4-hydrogen");
	assert.throws(() => requestHeaders(model, {
		apiKey: "option-key",
		headers: { "X-Goog-Api-Key": null },
	}), /No API key for provider: google/);
});

