import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import sessionRecall from "./session-recall.ts";
import toolSearch from "./tool-search.ts";
import codemode from "./codemode.ts";
import read from "./read.ts";
import edit from "./edit.ts";
import { editSession } from "./edit-history.ts";
import write from "./write.ts";
import toolResultContent from "./tool-result-content.ts";
import terminal from "./terminal/index.ts";
import executionResources from "./execution-resources.ts";

export default function primeTools(pi: ExtensionAPI): void {
	sessionRecall(pi);
	toolSearch(pi);
	codemode(pi);
	const history = editSession(pi);
	read(pi, history);
	edit(pi, history);
	write(pi);
	toolResultContent(pi);
	terminal(pi);
	executionResources(pi);
}
