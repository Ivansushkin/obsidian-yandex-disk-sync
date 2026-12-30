import type { SyncPresentation } from "./sync-status-presentation";

/** Own notices inside the settings tab instead of Obsidian's global notice area. */
export class SettingsStatusNotice {
	readonly element: HTMLElement;
	private status: HTMLElement;
	private messages: HTMLElement;
	private active = new Map<string, { notice: HTMLElement; timer: number }>();

	constructor(container: HTMLElement) {
		this.element = container.createDiv({
			cls: "yd-settings-notices",
			prepend: true,
		});
		this.status = this.element.createDiv({
			cls: "yd-settings-notice",
			attr: { role: "status", "aria-live": "polite" },
		});
		this.status.hidden = true;
		this.messages = this.element.createDiv();
	}

	update(presentation: SyncPresentation): void {
		const idle =
			presentation.state.status === "idle" &&
			presentation.state.lastOutcome !== "deferred";
		this.status.hidden = idle;
		this.status.textContent = idle
			? ""
			: [
					[presentation.text, presentation.progress]
						.filter(Boolean)
						.join(" "),
					presentation.detail,
				]
					.filter(Boolean)
					.join("\n");
	}

	show(message: string): void {
		const win = this.element.ownerDocument.defaultView;
		if (!win) {
			return;
		}
		const previous = this.active.get(message);
		if (previous) {
			win.clearTimeout(previous.timer);
		}
		const notice =
			previous?.notice ??
			this.messages.createDiv({
				cls: "yd-settings-notice",
				attr: { role: "status" },
				text: message,
			});
		const timer = win.setTimeout(() => {
			notice.remove();
			this.active.delete(message);
		}, 5000);
		this.active.set(message, { notice, timer });
	}

	hide(): void {
		const win = this.element.ownerDocument.defaultView;
		for (const { timer } of this.active.values()) {
			win?.clearTimeout(timer);
		}
		this.active.clear();
		this.element.remove();
		this.messages.replaceChildren();
		this.status.textContent = "";
		this.status.hidden = true;
	}
}
