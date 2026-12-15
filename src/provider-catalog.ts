import { InMemoryCredentialStore } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

// One isolated SDK catalog per extension load. Pi supplies live credentials.
export function providerCatalog() {
	return ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
}
