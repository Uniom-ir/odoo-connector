/** @odoo-module **/
// Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
// copyright and licensing details.
import { _t } from "@web/core/l10n/translation";
import { browser } from "@web/core/browser/browser";
import { registry } from "@web/core/registry";
import { TextField, textField } from "@web/views/fields/text/text_field";
import { Tooltip } from "@web/core/tooltip/tooltip";
import { usePopover } from "@web/core/popover/popover_hook";

import { useRef } from "@odoo/owl";

export class UniomVariablesTextField extends TextField {
    static template = "uniom_connector.UniomVariablesTextField";
    static components = { ...TextField.components };

    setup() {
        super.setup();
        this.variablesButtonRef = useRef("variablesButton");
        this.popover = usePopover(Tooltip, { animation: false, position: "left" });
    }

    get labels() {
        return {
            insertVariable: _t("Insert variable"),
            variable: _t("variable"),
            maxVariables: _t("You can set a maximum of 10 variables."),
        };
    }

    _onClickAddVariables() {
        const textarea = this.textareaRef.el;
        const originalContent = textarea.value;
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;

        const matches = Array.from(originalContent.matchAll(/{{([^{}]*)}}/g));
        if (matches.length >= 10) {
            this.popover.open(this.variablesButtonRef.el, {
                tooltip: this.labels.maxVariables,
            });
            browser.setTimeout(this.popover.close, 2600);
            return;
        }

        // Odoo 18 has no variable_type selector: infer the flavour from the
        // placeholders already present. Numbered bodies continue the
        // sequence; named bodies get an empty slot to fill in.
        const names = matches.map((match) => match[1].trim()).filter(Boolean);
        const numbered = names
            .filter((name) => /^\d+$/.test(name))
            .map(Number);
        const named = names.some((name) => !/^\d+$/.test(name));
        let newVariable = "{{}}";
        if (!named) {
            const nextVariable = Math.max(...numbered, 0) + 1;
            newVariable = `{{${nextVariable}}}`;
        }
        const separator = originalContent.slice(0, start) ? " " : "";
        textarea.value =
            originalContent.slice(0, start) +
            separator +
            newVariable +
            originalContent.slice(end, originalContent.length);
        // Trigger onInput from input_field hook to set field as dirty
        textarea.dispatchEvent(new InputEvent("input"));
        // Change event serves to both commit the changes in input_field and
        // trigger onchange for some fields
        textarea.dispatchEvent(new Event("change"));
        textarea.focus();
        const cursorOffset = newVariable === "{{}}" ? 2 : newVariable.length;
        const newCursorPos = start + separator.length + cursorOffset;
        textarea.setSelectionRange(newCursorPos, newCursorPos);
    }
}

export const uniomVariablesTextField = {
    ...textField,
    component: UniomVariablesTextField,
};

registry.category("fields").add("uniom_text_variables", uniomVariablesTextField);
