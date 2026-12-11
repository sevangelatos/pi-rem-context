/**
 * Module customization hooks so `node --test` (and plain `node` runs) resolve
 * host-provided packages from the installed Pi release when they are not
 * installed locally. Local resolution always wins; the host is the fallback.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { resolveHostRuntimeEntry, resolvePiNodeModules, toFileUrl } from "./resolve-pi-modules.mjs";

const hostNodeModules = resolvePiNodeModules();

function topLevelPackage(specifier) {
	const parts = specifier.split("/");
	return specifier.startsWith("@") && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0];
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier.startsWith(".") ||
			specifier.startsWith("/") ||
			specifier.startsWith("node:") ||
			specifier.startsWith("file:")
		) {
			return nextResolve(specifier, context);
		}
		try {
			return nextResolve(specifier, context);
		} catch (error) {
			const packageName = topLevelPackage(specifier);
			if (existsSync(join(hostNodeModules, packageName, "package.json"))) {
				return { url: toFileUrl(resolveHostRuntimeEntry(specifier, hostNodeModules)), shortCircuit: true };
			}
			throw error;
		}
	},
});
