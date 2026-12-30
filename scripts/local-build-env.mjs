import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

export const LOCAL_ENV_FILE = ".env";

/** Parse only the local build configuration, without exposing its contents. */
function readLocalEnvironment(rootDir) {
	const envPath = path.join(rootDir, LOCAL_ENV_FILE);
	if (!existsSync(envPath)) {
		return {};
	}

	const localEnvironment = Object.create(null);
	try {
		const lines = readFileSync(envPath, "utf8").split(/\r?\n/u);
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i].trim();
			if (!line || line.startsWith("#")) {
				continue;
			}
			const assignment =
				/^(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/u.exec(line);
			if (!assignment) {
				throw new Error("Unsupported assignment in .env");
			}
			const [, key, initial] = assignment;
			const destination =
				key === "YANDEX_PLUGIN_PATHS" || key === "YANDEX_PLUGIN_PATH";
			if (destination && Object.hasOwn(localEnvironment, key)) {
				throw new Error(`Duplicate ${key} in .env`);
			}
			let value = initial;
			if (destination && /^['"`]/u.test(value)) {
				const quote = value[0];
				const parts = [value.slice(1)];
				while (!parts.at(-1).includes(quote) && i + 1 < lines.length) {
					parts.push(lines[++i]);
				}
				const last = parts.pop();
				const end = last.indexOf(quote);
				if (end < 0 || !/^\s*(?:#.*)?$/u.test(last.slice(end + 1))) {
					throw new Error(`Invalid quoted ${key} in .env`);
				}
				parts.push(last.slice(0, end));
				localEnvironment[key] = parts.join("\n");
				continue;
			}
			// Preserve existing quoted values, including escapes the Node parser treats differently.
			const quoted =
				/^('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`)\s*(?:#.*)?$/u.exec(
					value,
				);
			if (!quoted) {
				localEnvironment[key] = value.split("#", 1)[0].trim();
				continue;
			}
			value = quoted[1];
			const inner = value.slice(1, -1);
			localEnvironment[key] = value.startsWith('"')
				? inner.replaceAll("\\n", "\n").replaceAll("\\r", "\r")
				: inner;
		}
	} catch (error) {
		throw new Error(`Cannot parse ${envPath}`, { cause: error });
	}

	return localEnvironment;
}

/** Read the build-time OAuth credential without logging its value. */
export function readLocalOAuthSecret(rootDir = process.cwd()) {
	return (
		process.env.YANDEX_OAUTH_CLIENT_SECRET?.trim() ||
		readLocalEnvironment(rootDir).YANDEX_OAUTH_CLIENT_SECRET?.trim() ||
		""
	);
}

/** Prefer a local multiline list, falling back to the original single path. */
export function readLocalPluginPaths(rootDir = process.cwd()) {
	const env = readLocalEnvironment(rootDir);
	const configured =
		env.YANDEX_PLUGIN_PATHS?.trim() || env.YANDEX_PLUGIN_PATH || "";
	const dirs = configured
		.split("\n")
		.map((dir) => dir.trim())
		.filter(Boolean);
	if (!dirs.every((dir) => path.isAbsolute(dir))) {
		throw new Error("Plugin installation paths in .env must be absolute.");
	}
	return [...new Set(dirs.map((dir) => path.resolve(dir)))];
}
