import assert from "node:assert/strict";
import test from "node:test";
import {
	hasPortablePathCollision,
	isLegacyPluginDataPath,
	isLegacyServicePathCollision,
	shouldSyncFile,
	shouldTraverseSyncDirectory,
} from "../src/utils/path-utils";

test("hidden selection follows whole segments and protects inactive sync profiles", () => {
	for (const path of [
		".prefs",
		"dir/.prefs",
		"dir/.a/b.md",
		".other/plugins/example/data.json",
		".git/config",
	]) {
		assert.equal(
			shouldSyncFile(path, ["**"], [], false, ".config"),
			false,
			path,
		);
		assert.equal(
			shouldSyncFile(path, ["**"], [], true, ".config"),
			true,
			path,
		);
	}
	for (const path of [
		"v1.2/note.md",
		"dir/_x",
		".other/plugins/yandex-disk-sync/data.json",
		".backup/x",
		".trash/y",
	]) {
		assert.equal(
			shouldSyncFile(path, ["**"], [], true, ".config"),
			!path.startsWith("."),
			path,
		);
	}
	assert.equal(
		shouldTraverseSyncDirectory(
			"dir/.a/nested",
			[],
			["**/.*/**"],
			true,
			".config",
		),
		false,
	);
});

test("explicit hidden includes grant only their own subtree and keep exclusion boundaries", () => {
	const includes = [
		"**",
		".profile3",
		"Notes/.aux/*.json",
		"**/.selected/**",
		".prefs",
		"config",
	];
	const exclude = [".profile3/cache", ".prefs"];
	const selected = (path: string, enabled = false) =>
		shouldSyncFile(path, includes, exclude, enabled, "config");
	const traversed = (path: string) =>
		shouldTraverseSyncDirectory(path, includes, exclude, false, "config");
	for (const path of [
		".profile3/app.json",
		".profile3/.nested/x",
		"Notes/.aux/a.json",
		"Notes/.selected/x",
		"config/appearance.json",
	]) {
		assert.ok(selected(path), path);
		assert.ok(traversed(path.slice(0, path.lastIndexOf("/"))), path);
	}
	for (const path of [
		"Notes/.aux/x.md",
		".profile30/a.json",
		".other/.selected/a",
		"Notes/.prefs",
	]) {
		assert.equal(selected(path), false, path);
		assert.equal(selected(path, true), true, path);
	}
	for (const path of [
		".prefs",
		".profile3/cache/x",
		".profile3/plugins/yandex-disk-sync/data.json",
	]) {
		assert.equal(selected(path), false, path);
		assert.equal(selected(path, true), false, path);
	}
	assert.equal(traversed(".other/.selected"), false);
	assert.equal(traversed(".profile3/cache/dir"), false);
	assert.ok(selected(".profile3/cache2/x"));
	assert.ok(
		shouldSyncFile(
			".profile/plugins/demo/a",
			[".profile/plugins"],
			[],
			false,
		),
	);
	assert.ok(
		shouldTraverseSyncDirectory(
			".profile/plugins",
			[".profile/plugins"],
			[],
			false,
			".config",
		),
	);
	assert.equal(
		shouldSyncFile(".profile/cache/a", [".profile/plugins"], [], false),
		false,
	);
	assert.ok(shouldSyncFile(".data/a", [".*/**"], [], false));
	assert.ok(
		shouldTraverseSyncDirectory(".data", [".data"], [], false, ".config"),
	);
	assert.equal(
		shouldSyncFile(".data/a", [".data"], [], true, ".config", false),
		false,
	);
	assert.equal(
		shouldSyncFile(".data/a", ["**", ".data"], [], false, ".config", false),
		false,
	);
});

test("portable path collisions block Force remote before local writes", () => {
	assert.equal(hasPortablePathCollision(["Notes/A.md", "notes/a.md"]), true);
	assert.equal(
		hasPortablePathCollision(["Cafe\u0301.md", "Caf\u00e9.md"]),
		true,
	);
	assert.equal(hasPortablePathCollision(["Remote.md", "remote.md"]), true);
	for (const paths of [
		["Foo/a.md", "foo/b.md"],
		["folder", "folder/note.md"],
		["Cafe\u0301/a", "Caf\u00e9/b"],
	]) {
		assert.equal(hasPortablePathCollision(paths), true, paths.join(", "));
	}
	assert.equal(
		hasPortablePathCollision(["one.md", "two.md", "one.md"]),
		false,
	);
	assert.equal(hasPortablePathCollision(["folder"], ["folder"]), true);
	assert.equal(
		hasPortablePathCollision(["folder/note.md"], ["folder"]),
		false,
	);
	assert.equal(
		hasPortablePathCollision(["__proto__", "日本語/Заметка.md"]),
		false,
	);
});

test("stable migration recognizes protected plugin and service paths", () => {
	assert.equal(
		isLegacyPluginDataPath(
			"vault-config/plugins/yandex-disk-sync/data.json",
		),
		true,
	);
	assert.equal(
		isLegacyPluginDataPath(
			"vault-config/plugins/obsidian-yandex-disk-sync/data.json",
		),
		true,
	);
	assert.equal(
		isLegacyPluginDataPath("vault-config/plugins/another/data.json"),
		false,
	);
	assert.equal(
		isLegacyServicePathCollision("notes/.obsidian-sync-index.json"),
		true,
	);
});

test("path filtering protects plugin storage while allowing other configured plugins", () => {
	const configDir = ".custom-config";
	for (const [relativePath, expected] of [
		["plugins/yandex-disk-sync/data.json", false],
		["plugins/yandex-disk-sync/debug.log", false],
		["yandex-disk-sync/debug.log", false],
		["plugins/another-plugin/data.json", true],
	] as const) {
		assert.equal(
			shouldSyncFile(
				`${configDir}/${relativePath}`,
				["**"],
				[],
				true,
				configDir,
			),
			expected,
			relativePath,
		);
	}
});
