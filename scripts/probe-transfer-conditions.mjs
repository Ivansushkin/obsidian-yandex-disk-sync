/** Synthetic transfer probes. Live mode requires an existing, dedicated, non-root sandbox.
 * Only fixed experiment names, status codes, elapsed time and comparisons leave the process.
 * The unique probe directory is intentionally retained for manual inspection.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

function state(code, body) {
	if (code !== 200) {
		return "unknown";
	}
	return ["success", "failed", "in-progress"].includes(body?.status)
		? body.status
		: "unknown";
}
function report(experiment, code, start, result) {
	process.stdout.write(
		JSON.stringify({
			experiment,
			code,
			ms: Math.round(performance.now() - start),
			result,
		}) + "\n",
	);
}
function dryRun() {
	for (const [code, status, expected] of [
		[0, "success", "unknown"],
		[404, "success", "unknown"],
		[403, "success", "unknown"],
		[200, "failed", "failed"],
		[200, "unexpected", "unknown"],
		[200, "in-progress", "in-progress"],
		[200, "success", "success"],
	]) {
		const start = performance.now();
		const actual = state(code, { status });
		assert.equal(actual, expected);
		report("synthetic-status", code, start, actual);
	}
}
async function live() {
	const parent = process.env.YANDEX_DISK_PROBE_PATH;
	const token = process.env.YANDEX_DISK_TOKEN;
	if (
		!token ||
		!parent?.startsWith("disk:/") ||
		parent
			.slice(6)
			.split("/")
			.some(
				(part) =>
					!part.trim() ||
					part === "." ||
					part === ".." ||
					part.includes("\\"),
			)
	) {
		throw new Error();
	}
	const root = parent + "/probe-" + randomUUID();
	const first = "first-" + randomUUID(),
		second = "second-" + randomUUID();
	const digest = (value) => createHash("md5").update(value).digest("hex");
	const request = async (url, params = {}, timeout = 15000) => {
		try {
			const res = await fetch(url, {
				...params,
				redirect: "error",
				signal: AbortSignal.timeout(timeout),
			});
			const text = await res.text();
			let json;
			try {
				json = JSON.parse(text);
			} catch {
				/* Empty or binary response. */
			}
			return { code: res.status, json, text };
		} catch {
			return { code: 0 };
		}
	};
	const api = (method, endpoint, query = {}) => {
		const url = new URL("https://cloud-api.yandex.net/v1/disk/" + endpoint);
		url.search = new URLSearchParams(query);
		return request(url, {
			method,
			headers: { Authorization: "OAuth " + token },
		});
	};
	const signed = (link) => {
		const url = new URL(link);
		if (
			url.protocol !== "https:" ||
			!url.hostname.endsWith(".yandex.net") ||
			url.username ||
			url.password ||
			url.port
		) {
			throw new Error();
		}
		return url;
	};
	const file = (name) => root + "/" + name;
	const status = async (name, link) => {
		const start = performance.now();
		if (
			typeof link.operation_id !== "string" ||
			!/^[-_a-zA-Z0-9]{1,512}$/.test(link.operation_id)
		) {
			report(name, 0, start, "unavailable");
			return;
		}
		const res = await api(
			"GET",
			"operations/" + encodeURIComponent(link.operation_id),
		);
		report(name, res.code, start, state(res.code, res.json));
	};
	const issue = async (path) => {
		const start = performance.now();
		const res = await api("GET", "resources/upload", {
			path,
			overwrite: "true",
		});
		report("issue", res.code, start, Boolean(res.json?.operation_id));
		if (res.code !== 200 || !res.json?.href) {
			throw new Error();
		}
		return res.json;
	};
	const put = async (name, link, body, timeout) => {
		const start = performance.now();
		const res = await request(
			signed(link.href),
			{ method: "PUT", body },
			timeout,
		);
		report(
			name,
			res.code,
			start,
			res.code === 201 ? "created" : "unconfirmed",
		);
		await status(name + "-status", link);
		if (res.code === 202) {
			for (const delay of [500, 1500, 3000]) {
				await wait(delay);
				await status(name + "-poll", link);
			}
		}
		return res.code;
	};
	const compare = async (name, path, value) => {
		const start = performance.now();
		const link = await api("GET", "resources/download", { path });
		const res =
			link.code === 200 && link.json?.href
				? await request(signed(link.json.href))
				: link;
		const same = res.code === 200 && res.text === value;
		report(name, res.code, start, same);
		return same;
	};
	const write = async (path, value) => {
		const link = await issue(path);
		await status("before", link);
		const code = await put("write", link, value);
		if (code !== 201 || !(await compare("control", path, value))) {
			throw new Error();
		}
		return link;
	};
	const remove = async (name, path, md5) => {
		const start = performance.now();
		const res = await api("DELETE", "resources", { path, md5 });
		report(
			name,
			res.code,
			start,
			res.code === 204 ? "deleted" : "unconfirmed",
		);
		if (res.code === 202) {
			await wait(3000);
		}
	};
	const start = performance.now();
	const created = await api("PUT", "resources", { path: root });
	report("create", created.code, start, created.code === 201);
	if (created.code !== 201) {
		throw new Error();
	}
	const unused = await issue(file("unused"));
	await status("unused", unused);
	const path = file("replace");
	const old = await write(path, first);
	await write(path, second);
	await status("after-replacement", old);
	for (const name of ["stale", "retry"]) {
		await remove(name, path, digest(first));
		if (!(await compare(name + "-preserved", path, second))) {
			break;
		}
	}
	const control = file("control");
	await write(control, first);
	await remove("matching", control, digest(first));
	const when = performance.now();
	const after = await api("GET", "resources", { path: control });
	report(
		"matching-absent",
		after.code,
		when,
		after.code === 404 && after.json?.error === "DiskNotFoundError",
	);
	const exclusive = file("exclusive");
	const issued = await api("GET", "resources/upload", {
		path: exclusive,
		overwrite: "false",
	});
	if (issued.code === 200 && issued.json?.href) {
		await write(exclusive, second);
		await put("exclusive", issued.json, first);
		await compare("competitor", exclusive, second);
	}
	const interrupted = await issue(file("interrupted"));
	await put("interrupted", interrupted, "x".repeat(4 * 1024 * 1024), 15);
	await wait(3000);
	await status("after-interruption", interrupted);
	if (process.argv.includes("--wait-expiry")) {
		await wait(31 * 60000);
		await status("unused-after-wait", unused);
	}
}
if (process.argv.length === 3 && process.argv[2] === "--dry-run") {
	dryRun();
} else if (
	process.argv[2] === "--live" &&
	(process.argv.length === 3 ||
		(process.argv.length === 4 && process.argv[3] === "--wait-expiry"))
) {
	try {
		await live();
	} catch {
		report("stopped", 0, performance.now(), "unverified");
		process.exitCode = 1;
	}
} else {
	process.exitCode = 2;
}
