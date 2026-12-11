/**
 * Runs `tsc --noEmit` with `paths` mappings that point the host-provided
 * packages at the installed Pi release, so the package typechecks without
 * local copies of @earendil-works/* or typebox.
 */
import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHostTypesEntry, resolvePiNodeModules } from "./resolve-pi-modules.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tscBin = join(root, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tscBin)) {
	console.error("pi-rem-context typecheck: typescript devDependency not found. Run `npm install` in the package root first.");
	process.exit(1);
}

let hostNodeModules;
try {
	hostNodeModules = resolvePiNodeModules();
} catch (error) {
	console.error(`pi-rem-context typecheck: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}

const hostPackages = ["@earendil-works/pi-coding-agent", "typebox"];
const paths = {};
for (const pkg of hostPackages) {
	try {
		paths[pkg] = [relative(root, resolveHostTypesEntry(pkg, hostNodeModules))];
	} catch (error) {
		console.error(`pi-rem-context typecheck: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}

const generatedConfig = join(root, ".tsconfig.typecheck.json");
writeFileSync(
	generatedConfig,
	`${JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { baseUrl: ".", paths } }, null, 2)}\n`,
);

try {
	const result = spawnSync(process.execPath, [tscBin, "--pretty", "false", "-p", generatedConfig], {
		cwd: root,
		stdio: "inherit",
	});
	process.exit(result.status ?? 1);
} finally {
	rmSync(generatedConfig, { force: true });
}
