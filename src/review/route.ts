import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function resolveReviewer(ctx: ExtensionContext, spec: string) {
	const token = /^([^/:\s]+)\/(\S+):([^:\s]+)$/.exec(spec);
	if (!token) throw Error("Expected PI_PRIME_REVIEW_MODEL=provider/model:thinking");
	const [, provider, id, level] = token;
	const model = ctx.modelRegistry.getAvailable().find((m) => m.provider === provider && m.id === id);
	if (!model) throw Error("Reviewer unavailable: " + provider + "/" + id);
	const thinkingLevel = getSupportedThinkingLevels(model).find((l) => l === level);
	if (!thinkingLevel) throw Error("Unsupported reviewer thinking level: " + level);
	return { model, thinkingLevel };
}
