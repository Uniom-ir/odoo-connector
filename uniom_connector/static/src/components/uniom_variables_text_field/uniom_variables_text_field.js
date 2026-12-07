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

/**
 * Text field with a "+ variable" helper, matching the WhatsApp template
 * editor: {{1}}, {{2}}, ... for positional templates (numbered in order) and
 * {{name}} for named ones. The body is still an ordinary Odoo text field, so
 * the usual {{ object.field }} syntax keeps working.
 */
export class UniomVariablesTextField extends TextField {
    static template = "uniom_connector.UniomVariablesTextField";
    static components = { ...TextField.components };

    setup() {
        super.setup();
        // Odoo 19 still exposes refs through useRef(); `this.textareaRef`
        // comes from web.TextField and points at the inherited textarea.
        this.variablesButtonRef = useRef("variablesButton");
        this.popover = usePopover(Tooltip, { animation: false, position: "left" });
    }

    /**
     * Templates migrated from the old form have no `variable_type`; infer
     * the numbering mode from the placeholders already in the body.
     */
    variableType(matches) {
        const explicit = this.props.record.data.variable_type;
        if (explicit) {
            return explicit;
        }
        return matches.some((match) => /^\d+$/.test((match[1] || "").trim()))
            ? "positional"
            : "named";
    }

    /**
     * Only numbered/named placeholders count towards the WhatsApp-style
     * 10-variable cap: standard Odoo expressions ({{ object.name }}, ...)
     * render through mail.render.mixin and are unlimited.
     */
    _customVariables(matches) {
        return matches.filter((match) => {
            const name = (match[1] || "").trim();
            return name && name !== "object" && !name.startsWith("object.");
        });
    }

    _onClickAddVariables() {
        const textarea = this.textareaRef.el;
        if (!textarea) {
            return;
        }
        const originalContent = textarea.value;
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;

        const matches = Array.from(originalContent.matchAll(/{{([^{}]*)}}/g));
        const customMatches = this._customVariables(matches);
        const variableType = this.variableType(customMatches);

        if (customMatches.length >= 10) {
            this.popover.open(this.variablesButtonRef.el, {
                tooltip: _t("You can set a maximum of 10 variables."),
            });
            browser.setTimeout(() => this.popover.close(), 2600);
            return;
        }

        let newVariable = "{{}}";
        if (variableType === "positional") {
            const numberedMatches = customMatches
                .map((match) => (match[1] || "").trim())
                .filter((name) => /^\d+$/.test(name))
                .map(Number);
            const nextVariable = Math.max(...numberedMatches, 0) + 1;
            newVariable = `{{${nextVariable}}}`;
        }
        const separator = originalContent.slice(0, start) ? " " : "";
        textarea.value =
            originalContent.slice(0, start) +
            separator +
            newVariable +
            originalContent.slice(end, originalContent.length);
        // trigger onInput from input_field hook to set the field as dirty
        textarea.dispatchEvent(new InputEvent("input"));
        // change commits the value and fires onchange for some fields
        textarea.dispatchEvent(new Event("change"));
        textarea.focus();
        const cursorOffset = variableType === "named" ? 2 : newVariable.length;
        const newCursorPos = start + separator.length + cursorOffset;
        textarea.setSelectionRange(newCursorPos, newCursorPos);
    }
}

export const uniomVariablesTextField = {
    ...textField,
    component: UniomVariablesTextField,
    additionalClasses: [...(textField.additionalClasses || []), "o_field_text"],
};

registry.category("fields").add("uniom_text_variables", uniomVariablesTextField);
