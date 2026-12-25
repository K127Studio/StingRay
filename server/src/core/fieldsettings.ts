import { applySecret, resolveSecret, secretState, type SecretInput, type SecretState } from "./secret.js";

/**
 * Settings where one of several companies is chosen (how email is sent, which AI is used), described as
 * data: the form is drawn from the same list the server reads. Secrets are stored encrypted.
 */

export interface SettingField {
  key: string;
  label: string;
  placeholder?: string;
  hint?: string;
  /** Stored encrypted, never sent back to the browser. */
  secret?: boolean;
  /** An environment variable that stands in while the field is empty. */
  env?: string;
  default?: string;
  /** A list to choose from instead of typing. */
  options?: { value: string; label: string }[];
  optional?: boolean;
}
export interface Choice<Id extends string> {
  id: Id;
  label: string;
  /** One line under the select: what it is and what it needs. */
  summary: string;
  fields: SettingField[];
}
export type Values = Record<string, string>;
type ByChoice<Id extends string, T> = Record<Id, Record<string, T>>;

/** Plain fields with `input` over `current`: what is not given stays as it is. */
export const mergeValues = (fields: SettingField[], current: Partial<Values> | undefined, input?: Partial<Values>): Values =>
  Object.fromEntries(fields.map((f) => [f.key, String(input?.[f.key] ?? current?.[f.key] ?? f.default ?? "").trim()]));

const each = <Id extends string, T>(choices: Choice<Id>[], make: (choice: Choice<Id>) => Record<string, T>) => Object.fromEntries(choices.map((c) => [c.id, make(c)])) as ByChoice<Id, T>;

/** What is stored over the defaults, so a field added later has a value. Secrets still encrypted. */
export const storedChoices = <Id extends string>(choices: Choice<Id>[], stored?: Partial<ByChoice<Id, string>>) => each(choices, (c) => mergeValues(c.fields, stored?.[c.id]));

/** Secrets in plain text, or from their environment variable. Never send it out. */
export const openChoices = <Id extends string>(choices: Choice<Id>[], values: ByChoice<Id, string>) =>
  each(choices, (c) => Object.fromEntries(c.fields.map((f) => [f.key, f.secret ? resolveSecret(values[c.id][f.key], f.env) : values[c.id][f.key]])));

/** For the browser: the plain fields, and of each secret only whether it is there. */
export const publicChoices = <Id extends string>(choices: Choice<Id>[], values: ByChoice<Id, string>) => ({
  values: each(choices, (c) => Object.fromEntries(c.fields.filter((f) => !f.secret).map((f) => [f.key, values[c.id][f.key]]))),
  secrets: each<Id, SecretState>(choices, (c) => Object.fromEntries(c.fields.filter((f) => f.secret).map((f) => [f.key, secretState(values[c.id][f.key], f.env)]))),
});

export const applyChoices = <Id extends string>(choices: Choice<Id>[], current: ByChoice<Id, string>, input?: Partial<ByChoice<Id, string>>, secrets?: Partial<ByChoice<Id, SecretInput>>) =>
  each(choices, (c) => ({
    ...mergeValues(c.fields.filter((f) => !f.secret), current[c.id], input?.[c.id]),
    ...Object.fromEntries(c.fields.filter((f) => f.secret).map((f) => [f.key, applySecret(current[c.id][f.key], secrets?.[c.id]?.[f.key])])),
  }));

/** Labels of the fields that are needed and still empty. */
export const missingFields = (fields: SettingField[], values: Partial<Values> | undefined) => fields.filter((f) => !f.optional && !String(values?.[f.key] ?? "").trim()).map((f) => f.label);
