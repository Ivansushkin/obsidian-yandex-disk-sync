import { readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	analyzeScenarioCatalog,
	parseScenarioEvidence,
} from "./scenario-catalog.mjs";

/** Use the same evidence and default test suite for local checks and releases. */
export function checkProjectScenarios(scripts) {
	const catalog = readFileSync("docs/SYNC_USER_SCENARIOS.md", "utf8");
	const smoke = readFileSync("docs/SMOKE_TESTS.md", "utf8");
	const tests = new Map(
		readdirSync("tests")
			.filter((name) => name.endsWith(".test.ts"))
			.sort()
			.map((name) => [
				`tests/${name}`,
				readFileSync(`tests/${name}`, "utf8"),
			]),
	);
	return analyzeScenarioCatalog(catalog, tests, smoke, scripts);
}

/** Print only the requested scenario or family and its verification sources. */
function main(query) {
	const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
	const { errors, rows, manual, owners } = checkProjectScenarios(scripts);
	if (errors.length) {
		console.error(errors.join("\n"));
		process.exitCode = 1;
		return;
	}
	if (!query) {
		console.log(
			`Validated references for ${rows.length} scenarios. Tests were not run.`,
		);
		return;
	}
	const selected = rows.filter(
		({ id }) => id === query || id.slice(0, id.lastIndexOf("-")) === query,
	);
	if (!selected.length) {
		console.error(`Unknown scenario or family: ${query}`);
		process.exitCode = 1;
		return;
	}
	for (const row of selected) {
		console.log(
			`\n${row.id} ${row.priority}  docs/SYNC_USER_SCENARIOS.md:${row.line}`,
		);
		console.log(row.condition, "→", row.expected);
		console.log(row.evidence);
		for (const [id, { covered, line }] of manual) {
			if (covered.has(row.id)) {
				console.log(`${id} docs/SMOKE_TESTS.md:${line}`);
			}
		}
		const files = parseScenarioEvidence(row.evidence).autoNames.flatMap(
			(name) => owners.get(name) ?? [],
		);
		for (const file of new Set(files)) {
			console.log(file);
		}
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main(process.argv[2]?.toUpperCase());
}
