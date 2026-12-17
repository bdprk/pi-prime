import { createToolSearchExtension, type ExtensionAPI, type ToolDefinition, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Pointer } from "typebox/value";
import { isDeclarableInputSchema, isDiscoverable, parseToolQuery, searchDescription, signatureLookup } from "./tool-discovery.ts";
import { defaultToolOptions, isGptModel } from "./tool-mode.ts";
import { isRecord } from "./utils.ts";

const description = "Find tools by capability or name. Results show how to call each match. Newly loaded tools accept direct calls on the next turn.";
const defaultLimit = 8;
const parameters = Type.Object({
	query: Type.String({ minLength: 1, description: "Describe a capability or list exact names in priority order. Separate names with spaces or commas." }),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: `Maximum matches, including tools already available (default ${defaultLimit}).` })),
});

// Pi rechecks candidate schemas before ranking and mistakes keys in $defs and
// examples for parameter names. Pass just the text its BM25 index uses. The
// registered schema stays intact for declarations and actual calls.
const noParameters = Type.Object({});
function rankingText(tool: ToolInfo): string {
	const parts = [searchDescription(tool)];
	const seen = new Set<object>();
	function visit(schema: unknown) {
		if (!isRecord(schema) || seen.has(schema)) return;
		seen.add(schema);
		if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
			let pointer: string;
			try { pointer = decodeURIComponent(schema.$ref.slice(1)); }
			catch { pointer = ""; }
			if (pointer) visit(Pointer.Get(tool.parameters, pointer));
		}
		if (typeof schema.description === "string") parts.push(schema.description);
		if (isRecord(schema.properties)) {
			for (const [name, property] of Object.entries(schema.properties)) {
				parts.push(name);
				visit(property);
			}
		}
		visit(schema.items);
		for (const variants of [schema.anyOf, schema.oneOf, schema.allOf]) {
			if (Array.isArray(variants)) variants.forEach(visit);
		}
	}
	visit(tool.parameters);
	return parts.join(" ");
}

// Use Pi's ranker for natural language. Explicit names load only those tools, in
// query order, even when they are already active.
// Replaces Pi's built-in tool-search automatically; disable "-builtin:tool-search" to silence the startup notice.
export default function toolSearch(pi: ExtensionAPI): void {
	createToolSearchExtension()({
		...pi,
		// Let the bundled ranker see callable tools, including direct ones, without changing the live selection.
		getAllTools() {
			const active = new Set(pi.getActiveTools());
			return pi.getAllTools().filter(tool => (isDiscoverable(tool) && isDeclarableInputSchema(tool.parameters)) || (tool.exposure === "direct" && active.has(tool.name)))
				.map(tool => ({ ...tool, description: rankingText(tool), parameters: noParameters, exposure: "deferred" as const }));
		},
		getActiveTools: () => [],
		setActiveTools: () => {},
		registerTool(definition) {
			const tool = definition as unknown as ToolDefinition<typeof parameters>;
			pi.registerTool({
				...tool,
				...defaultToolOptions(),
				description,
				promptSnippet: "Find tools and load matches for direct calls",
				parameters,
				executionMode: "sequential",
				prepareLoadout(loadout) {
					// Pi waits for pending namespaces before it executes tool_search.
					if (!pi.getPendingNamespaces().length && !loadout.callable.some(tool => isDiscoverable({ exposure: loadout.getExposure(tool.name) }) && isDeclarableInputSchema(tool.parameters))) {
						return { hiddenDeclarations: [tool.name] };
					}
					const hasCodemode = loadout.declared.some(tool => tool.name === "codemode");
					return { descriptions: { [tool.name]: description + (hasCodemode
						? " Inside codemode, `return await api(...)` shows signatures without loading tools for direct use. Use `await searchTools(query)` for programmatic searches."
						: "") } };
				},
				async execute(...args) {
					const { query, limit = defaultLimit } = args[1];
					if (!query.trim() || !Number.isInteger(limit) || limit <= 0) return tool.execute(...args);
					const active = new Set(pi.getActiveTools());
					const registered = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
					const ctx = args[4];
					const scriptTools = active.has("codemode") && isGptModel(ctx?.model) ? new Set(ctx.tools.map(tool => tool.name)) : undefined;
					const route = (name: string) => {
						const info = registered.get(name);
						if (!info) return;
						if (isDiscoverable(info)) {
							if (isDeclarableInputSchema(info.parameters)) return "load";
							return active.has("codemode") && ctx?.tools?.some(t => t.name === name) ? "scripted" : undefined;
						}
						if (!active.has(name)) return;
						if (info.exposure === "model-only" || (!scriptTools && info.exposure === "direct")) return "direct";
						if (scriptTools?.has(name)) return "scripted";
					};
					const { names, explicit } = parseToolQuery(query, new Set(registered.keys()));
					const matches = explicit ? names.filter(route) : ((await tool.execute(...args)).details as { loaded: string[] }).loaded;
					const selected = matches.slice(0, limit);
					const added = selected.filter(name => !active.has(name) && route(name) === "load");
					if (added.length) pi.setActiveTools([...pi.getActiveTools(), ...added]);
					const available = new Set(pi.getActiveTools());
					const visible = selected.filter(name => available.has(name) || route(name) === "scripted");
					const loaded: string[] = [];
					const lines: string[] = [];
					for (let i = 0; i < visible.length;) {
						const name = visible[i++], entry = route(name);
						if (entry === "load") {
							loaded.push(name);
							lines.push(`- ${name} (${active.has(name) ? "already loaded" : "available next turn"}): ${registered.get(name)!.description.trim().split(/\r?\n/)[0]}`);
						} else if (entry) {
							const group = [name];
							while (i < visible.length && route(visible[i]) === entry) group.push(visible[i++]);
							lines.push(entry === "direct" ? `Already available for direct calls: ${group.join(", ")}.`
								: `Available inside codemode: ${group.join(", ")}. Inspect a signature with ${signatureLookup(name)} or call a tool with \`await tools.<name>(args)\`.`);
						}
					}
					const unavailable = explicit ? names.filter(name => registered.has(name) && !route(name)) : [];
					const unmatched = explicit ? names.filter(name => !registered.has(name)) : [];
					if (unavailable.length) lines.push(`Unavailable through tool_search: ${unavailable.join(", ")}.`);
					if (unmatched.length) lines.push(`Unmatched names: ${unmatched.join(", ")}. Check the spelling or search for the capability separately.`);
					if (matches.length > limit) lines.push(`Showing ${limit} matches. Increase limit for more.`);
					return {
						content: [{
							type: "text",
							text: lines.length ? lines.join("\n") : "No matching tools found. Try an exact name or a short description of the capability.",
						}],
						details: { loaded },
					};
				},
			});
		},
	});
}
