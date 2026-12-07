// Custom Carbon Nota themed modal dialogs (replaces native browser prompt/confirm/alert).

import { t } from "./lang.ts";
import { h } from "./svg.ts";

export interface PromptDialogOptions {
  title: string;
  label: string;
  value?: string;
  placeholder?: string;
  hint?: string;
  confirmLabel?: string;
  /** Validate trimmed value; return an error string to keep the dialog open, or null if valid. */
  validate?: (value: string) => string | null;
}

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
}

/** Open a themed text-input modal with inline validation (VS Code-style filename stem selection). */
export function promptDialog(opts: PromptDialogOptions): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      dlg.close();
      dlg.remove();
      resolve(val);
    };

    const err = h("p", { className: "warning small", role: "alert", hidden: true });
    const input = h("input", {
      type: "text",
      className: "mono grow",
      value: opts.value ?? "",
      placeholder: opts.placeholder ?? "",
      autocomplete: "off",
      spellcheck: false,
      "aria-label": opts.label,
      oninput: () => {
        if (!err.hidden) err.hidden = true;
      },
    }) as HTMLInputElement;

    const submit = () => {
      const val = input.value.trim();
      const problem = opts.validate ? opts.validate(val) : (val ? null : t("Enter a value."));
      if (problem) {
        err.textContent = problem;
        err.hidden = false;
        input.focus();
        return;
      }
      finish(val);
    };

    const form = h("form", {
      className: "prompt-form",
      onsubmit: (e: Event) => {
        e.preventDefault();
        submit();
      },
    },
      h("header", { className: "share-head" },
        h("h2", {}, opts.title),
        h("button", { type: "button", className: "icon quiet", "data-icon": "x", title: "Close", "aria-label": "Close", onclick: () => finish(null) }),
      ),
      h("label", { className: "share-field" },
        h("span", { className: "small muted" }, opts.label),
        input,
      ),
      opts.hint ? h("p", { className: "muted small" }, opts.hint) : null,
      err,
      h("div", { className: "buttons" },
        h("button", { type: "button", onclick: () => finish(null) }, "Cancel"),
        h("button", { type: "submit", className: "primary" }, opts.confirmLabel ?? "Save"),
      ),
    );

    const dlg = h("dialog", { className: "deploy prompt-dlg" }, form) as HTMLDialogElement;
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(null);
    });
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) finish(null);
    });
    document.body.append(dlg);
    dlg.showModal();
    input.focus();

    // Select only the filename stem (preserving parent folder prefix and extension, like VS Code).
    const v = input.value;
    if (v) {
      const slash = v.lastIndexOf("/") + 1;
      const dot = v.lastIndexOf(".");
      const end = dot > slash ? dot : v.length;
      input.setSelectionRange(slash, end);
    }
  });
}

/** Open a themed confirmation modal. */
export function confirmDialog(opts: ConfirmDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      dlg.close();
      dlg.remove();
      resolve(ok);
    };

    const dlg = h("dialog", { className: "deploy prompt-dlg" },
      h("header", { className: "share-head" },
        h("h2", {}, opts.title),
        h("button", { type: "button", className: "icon quiet", "data-icon": "x", title: "Close", "aria-label": "Close", onclick: () => finish(false) }),
      ),
      h("p", { className: "small" }, opts.message),
      h("div", { className: "buttons" },
        h("button", { type: "button", onclick: () => finish(false) }, "Cancel"),
        h("button", { type: "button", className: opts.danger ? "danger" : "primary", onclick: () => finish(true) }, opts.confirmLabel ?? "OK"),
      ),
    ) as HTMLDialogElement;
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(false);
    });
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) finish(false);
    });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/** Open a themed error/info notice modal. */
export function noticeDialog(title: string, message: string): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      dlg.close();
      dlg.remove();
      resolve();
    };
    const dlg = h("dialog", { className: "deploy prompt-dlg" },
      h("header", { className: "share-head" },
        h("h2", {}, title),
        h("button", { type: "button", className: "icon quiet", "data-icon": "x", title: "Close", "aria-label": "Close", onclick: finish }),
      ),
      h("p", { className: "small" }, message),
      h("div", { className: "buttons" },
        h("button", { type: "button", className: "primary", onclick: finish }, "Close"),
      ),
    ) as HTMLDialogElement;
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish();
    });
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) finish();
    });
    document.body.append(dlg);
    dlg.showModal();
  });
}
