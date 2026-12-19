import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodemodeExtension, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import codemode from "../src/codemode.ts";

test("cyclic Code Mode output preserves own __proto__ fields from JSON", async () => {
	let tool!: ToolDefinition;
	const pi = {
		on: () => () => {},
		registerTool: (definition: ToolDefinition) => { tool = definition; },
		registerToolRenderer() {},
		getPendingNamespaces: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
	} as unknown as ExtensionAPI;
	await createCodemodeExtension()(pi);
	codemode(pi);
	const result = await tool.execute("cyclic", { code: `
		const record = JSON.parse('{"__proto__":{"id":42}}');
		record.self = record;
		text(record);
	` }, undefined, undefined, undefined as never);
	assert.equal(result.isError, undefined);
	const output = result.content[1];
	assert.ok(output.type === "text");
	assert.deepEqual(JSON.parse(output.text), { ["__proto__"]: { id: 42 }, self: "[Circular]" });
});


