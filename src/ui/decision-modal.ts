import { t } from "../i18n";
import { App, Modal, Setting } from "obsidian";

/** Resolve one explicit decision, treating dismissal as its safe fallback. */
export class DecisionModal<T extends string | null> extends Modal {
	private settled = false;
	constructor(
		app: App,
		private readonly title: string,
		private readonly description: string,
		private readonly choices: {
			label: string;
			value: T;
			cta?: boolean;
			warning?: boolean;
		}[],
		private readonly fallback: T,
		private readonly resolve: (value: T) => void,
	) {
		super(app);
	}
	onOpen(): void {
		this.contentEl.createEl("h2", { text: this.title });
		this.contentEl.createEl("p", { text: this.description });
		const row = new Setting(this.contentEl);
		row.settingEl.addClass("sync-modal-actions");
		for (const choice of this.choices) {
			row.addButton((button) => {
				button.setButtonText(choice.label);
				if (choice.warning) {
					button.setDestructive().setCta();
				} else if (choice.cta) {
					button.setCta();
				}
				button.onClick(() => {
					this.finish(choice.value);
					this.close();
				});
			});
		}
	}
	onClose(): void {
		this.finish(this.fallback);
		this.contentEl.empty();
	}
	private finish(value: T): void {
		if (!this.settled) {
			this.settled = true;
			this.resolve(value);
		}
	}
}

/** Expanding the old configuration-only selection requires explicit consent. */
export function confirmHiddenSync(
	app: App,
	migration: boolean,
	applyPatterns = false,
): Promise<boolean> {
	return new Promise((resolve) =>
		new DecisionModal(
			app,
			t("settings.sync_hidden"),
			(migration ? t("settings.hidden_migration") + " " : "") +
				(applyPatterns ? t("settings.hidden_apply_before") + " " : "") +
				t("settings.hidden_warning", {
					configDir: app.vault.configDir,
				}),
			[
				{ label: t("settings.hidden_decline"), value: "off" },
				{ label: t("settings.hidden_enable"), value: "on", cta: true },
			],
			"off",
			(value) => resolve(value === "on"),
		).open(),
	);
}

/** Existing patterns can select more files under the new rules, even with the switch off. */
export function confirmHiddenPatterns(app: App): Promise<boolean> {
	return new Promise((resolve) =>
		new DecisionModal(
			app,
			t("settings.hidden_pattern_title"),
			t("settings.hidden_pattern_warning"),
			[
				{ label: t("settings.hidden_pattern_keep"), value: "keep" },
				{
					label: t("settings.hidden_pattern_apply"),
					value: "apply",
					cta: true,
				},
			],
			"keep",
			(value) => resolve(value === "apply"),
		).open(),
	);
}
