/**
 * Locates the host Pi installation's node_modules so this package's tests and
 * typecheck can resolve the host-provided packages (@earendil-works/*,
 * typebox) without installing duplicate copies.
 *
 * Lookup order:
 *   1. PI_NODE_MODULES environment variable.
 *   2. <agent dir>/install/current-version -> <agent dir>/install/releases/<version>/node_modules
 *      (agent dir: PI_AGENT_DIR, else ~/.pi/agent).
 *   3. Highest-versioned release directory under <agent dir>/install/releases.
 *   4. The `pi` executable on PATH, followed through symlinks into a release.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readlinkSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REQUIRED_PACKAGES = ["@earendil-works/pi-coding-agent", "typebox"];

function hasHostPackages(nodeModulesDir) {
	if (typeof nodeModulesDir !== "string") return false;
	return REQUIRED_PACKAGES.every((pkg) => existsSync(join(nodeModulesDir, pkg, "package.json")));
}

function agentDir() {
	return process.env.PI_AGENT_DIR ? resolve(process.env.PI_AGENT_DIR) : join(homedir(), ".pi", "agent");
}

function fromCurrentVersionFile(dir) {
	try {
		const version = readFileSync(join(dir, "install", "current-version"), "utf8").trim();
		const candidate = join(dir, "install", "releases", version, "node_modules");
		return hasHostPackages(candidate) ? candidate : undefined;
	} catch {
		return undefined;
	}
}

function compareVersions(a, b) {
	const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
	const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const diff = (right[i] ?? 0) - (left[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

function fromReleasesScan(dir) {
	let names;
	try {
		names = readdirSync(join(dir, "install", "releases"));
	} catch {
		return undefined;
	}
	const versions = names
		.filter((name) => {
			try {
				return statSync(join(dir, "install", "releases", name)).isDirectory();
			} catch {
				return false;
			}
		})
		.sort(compareVersions);
	for (const version of versions) {
		const candidate = join(dir, "install", "releases", version, "node_modules");
		if (hasHostPackages(candidate)) return candidate;
	}
	return undefined;
}

function fromPathExecutable() {
	let found;
	try {
		found = execFileSync("sh", ["-c", "command -v pi 2>/dev/null"], { encoding: "utf8" }).trim();
	} catch {
		return undefined;
	}
	if (!found) return undefined;
	let current = resolve(found);
	for (let hops = 0; hops < 32; hops++) {
		let target;
		try {
			target = readlinkSync(current);
		} catch {
			break;
		}
		current = resolve(dirname(current), target);
	}
	for (let dir = dirname(current); ; dir = dirname(dir)) {
		if (basename(dir) === "node_modules" && hasHostPackages(dir)) return dir;
		if (dirname(dir) === dir) return undefined;
	}
}

/**
 * Returns the absolute path of a node_modules directory that provides the
 * host-provided packages, or throws with actionable guidance when none exists.
 */
export function resolvePiNodeModules() {
	if (process.env.PI_NODE_MODULES) {
		const dir = isAbsolute(process.env.PI_NODE_MODULES) ? process.env.PI_NODE_MODULES : resolve(process.env.PI_NODE_MODULES);
		if (!hasHostPackages(dir)) {
			throw new Error(`PI_NODE_MODULES does not provide the host Pi packages: ${dir}`);
		}
		return dir;
	}
	const dir = agentDir();
	const found = fromCurrentVersionFile(dir) ?? fromReleasesScan(dir) ?? fromPathExecutable();
	if (!found) {
		throw new Error(
			`Could not locate a node_modules directory providing ${REQUIRED_PACKAGES.join(", ")}.\n` +
				`Looked in ${dir} (managed install) and on PATH. Install Pi, or set PI_NODE_MODULES to a suitable node_modules directory.`,
		);
	}
	return found;
}

function splitSpecifier(specifier) {
	if (
		typeof specifier !== "string" ||
		specifier === "" ||
		specifier.startsWith(".") ||
		specifier.startsWith("/") ||
		specifier.startsWith("node:") ||
		specifier.startsWith("file:")
	) {
		throw new Error(`Not a bare package specifier: ${String(specifier)}`);
	}
	const parts = specifier.split("/");
	const packageName = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
	const subpath = specifier.slice(packageName.length);
	return { packageName, subpath };
}

function pickCondition(node, kinds, depth = 0) {
	if (depth > 8) return undefined;
	if (typeof node === "string") return node;
	if (node && typeof node === "object") {
		for (const kind of kinds) {
			const found = pickCondition(node[kind], kinds, depth + 1);
			if (found) return found;
		}
	}
	return undefined;
}

function resolveExportTarget(packageDir, specifier, kinds) {
	const { packageName, subpath } = splitSpecifier(specifier);
	let pkg;
	try {
		pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
	} catch {
		throw new Error(`Cannot read package.json for ${packageName} in host node_modules`);
	}
	const exportKey = subpath === "" ? "." : `.${subpath}`;
	const exports = pkg.exports && typeof pkg.exports === "object" ? pkg.exports : undefined;
	let relative = exports ? pickCondition(exports[exportKey], kinds) : undefined;
	if (relative === undefined && subpath === "") {
		for (const kind of kinds) {
			if (typeof pkg[kind] === "string") {
				relative = pkg[kind];
				break;
			}
		}
	}
	if (typeof relative !== "string") {
		throw new Error(`Package ${packageName} exposes no ${kinds.join("/")} entry for "${specifier}"`);
	}
	const file = join(packageDir, relative);
	if (!existsSync(file)) {
		throw new Error(`Resolved entry for "${specifier}" does not exist: ${file}`);
	}
	// Type resolution mirrors tsc: when an exports map has no "types" condition,
	// declarations sit next to the runtime file (index.mjs -> index.d.mts).
	if (kinds[0] === "types" && /\.(mjs|cjs|js)$/.test(file)) {
		const declaration = file
			.replace(/\.mjs$/, ".d.mts")
			.replace(/\.cjs$/, ".d.cts")
			.replace(/\.js$/, ".d.ts");
		if (existsSync(declaration)) return declaration;
	}
	return file;
}

/** Resolves a bare specifier to an absolute file path using the host node_modules. */
export function resolveHostEntry(specifier, nodeModulesDir, kinds) {
	const { packageName } = splitSpecifier(specifier);
	const packageDir = join(nodeModulesDir, packageName);
	if (!existsSync(join(packageDir, "package.json"))) {
		throw new Error(`Package ${packageName} is not present in the host node_modules: ${nodeModulesDir}`);
	}
	return resolveExportTarget(packageDir, specifier, kinds);
}

/** Runtime (ESM-first) entry point for a bare specifier in the host node_modules. */
export function resolveHostRuntimeEntry(specifier, nodeModulesDir) {
	return resolveHostEntry(specifier, nodeModulesDir, ["import", "module", "default", "require"]);
}

/** Type-declaration entry point for a bare specifier in the host node_modules. */
export function resolveHostTypesEntry(specifier, nodeModulesDir) {
	return resolveHostEntry(specifier, nodeModulesDir, ["types", "import", "module", "default"]);
}

/** Converts an absolute host module path to a file URL. */
export function toFileUrl(absolutePath) {
	return pathToFileURL(absolutePath).href;
}
