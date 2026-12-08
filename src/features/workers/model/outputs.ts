// What a quarantined sub session hands back. A sub session in a sandbox never talks to an agent:
// its owner declares the fields of its output when it creates it, the sub session submits values
// for exactly those fields, and the user reviews each output before handing it to an agent to
// continue or rejecting it.

import { z } from "zod";

const DEFAULT_TEXT_LENGTH = 1_000;
const DEFAULT_LIST_ITEMS = 20;
const DEFAULT_ITEM_LENGTH = 200;
const DEFAULT_PATCH_LENGTH = 100_000;

const fieldDescription = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .describe("What the field holds, for the sub session that fills it and the user who reads it.");
const optionalField = z
  .literal(true)
  .optional()
  .describe("Set when the sub session may leave the field out.");

const outputFieldSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text"),
      description: fieldDescription,
      optional: optionalField,
      maxLength: z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .optional()
        .describe(`The most characters it may hold; ${DEFAULT_TEXT_LENGTH} unless set.`),
    })
    .strict(),
  z
    .object({ type: z.literal("number"), description: fieldDescription, optional: optionalField })
    .strict(),
  z
    .object({ type: z.literal("boolean"), description: fieldDescription, optional: optionalField })
    .strict(),
  z
    .object({
      type: z.literal("choice"),
      description: fieldDescription,
      optional: optionalField,
      options: z
        .array(z.string().trim().min(1).max(100))
        .min(2)
        .max(20)
        .describe("The values it may take."),
    })
    .strict(),
  z
    .object({
      type: z.literal("list"),
      description: fieldDescription,
      optional: optionalField,
      maxItems: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe(`The most items it may hold; ${DEFAULT_LIST_ITEMS} unless set.`),
      maxLength: z
        .number()
        .int()
        .min(1)
        .max(2_000)
        .optional()
        .describe(`The most characters an item may hold; ${DEFAULT_ITEM_LENGTH} unless set.`),
    })
    .strict(),
  z
    .object({
      type: z.literal("patch"),
      description: fieldDescription,
      optional: optionalField,
      maxLength: z
        .number()
        .int()
        .min(1)
        .max(400_000)
        .optional()
        .describe(`The most characters the diff may hold; ${DEFAULT_PATCH_LENGTH} unless set.`),
    })
    .strict()
    .describe(
      "A unified diff, as git diff prints it, which the user reviews before an agent applies it.",
    ),
]);
export type OutputField = z.infer<typeof outputFieldSchema>;

/** An output's fields by name, as its owner declared them. */
export const outputFieldsSchema = z
  .record(
    z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/, "A field name is camelCase, such as branchName"),
    outputFieldSchema,
  )
  .refine((fields) => {
    const count = Object.keys(fields).length;
    return count >= 1 && count <= 20;
  }, "An output has 1 to 20 fields");
export type OutputFields = z.infer<typeof outputFieldsSchema>;

/** What an owner declares when it creates a quarantined sub session. */
export const outputSpecSchema = z
  .object({
    fields: outputFieldsSchema.describe(
      "The fields the sandbox submits, by camelCase name. Prefer choices, numbers, and short text: the user reads each output before an agent does.",
    ),
    deliverTo: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe(
        "The team agent, by name, that the user hands each output to unless they pick another; you unless set.",
      ),
  })
  .strict();
export type OutputSpec = z.infer<typeof outputSpecSchema>;

export type OutputValue = string | number | boolean | string[];
export type OutputValues = Record<string, OutputValue>;

/** Values for exactly these fields, within each one's limits, as `submit_output` takes them. */
export function outputValuesSchema(fields: OutputFields): z.ZodType<OutputValues> {
  return z
    .object(
      Object.fromEntries(
        Object.entries(fields).map(([name, field]) => {
          const value = fieldValueSchema(field).describe(field.description);
          return [name, field.optional ? value.optional() : value];
        }),
      ),
    )
    .strict() as unknown as z.ZodType<OutputValues>;
}

function fieldValueSchema(field: OutputField): z.ZodType<OutputValue> {
  switch (field.type) {
    case "text":
      return z.string().max(field.maxLength ?? DEFAULT_TEXT_LENGTH);
    case "number":
      return z.number();
    case "boolean":
      return z.boolean();
    case "choice":
      return z.enum(field.options as [string, ...string[]]);
    case "list":
      return z
        .array(z.string().max(field.maxLength ?? DEFAULT_ITEM_LENGTH))
        .max(field.maxItems ?? DEFAULT_LIST_ITEMS);
    case "patch":
      return z
        .string()
        .max(field.maxLength ?? DEFAULT_PATCH_LENGTH)
        .regex(/^(diff --git |--- )/, "A patch is a unified diff, as git diff prints it");
  }
}

/** The fields as the sub session's brief lists them, one per line. */
export function renderOutputFields(fields: OutputFields): string {
  return Object.entries(fields)
    .map(([name, field]) => `- ${name} (${describeField(field)}): ${field.description}`)
    .join("\n");
}

function describeField(field: OutputField): string {
  const kind = (() => {
    switch (field.type) {
      case "text":
        return `text, up to ${field.maxLength ?? DEFAULT_TEXT_LENGTH} characters`;
      case "number":
        return "number";
      case "boolean":
        return "true or false";
      case "choice":
        return `one of ${field.options.map((option) => JSON.stringify(option)).join(", ")}`;
      case "list":
        return `list of up to ${field.maxItems ?? DEFAULT_LIST_ITEMS} items, each up to ${field.maxLength ?? DEFAULT_ITEM_LENGTH} characters`;
      case "patch":
        return `a unified diff from git diff, up to ${field.maxLength ?? DEFAULT_PATCH_LENGTH} characters`;
    }
  })();
  return field.optional ? `${kind}, optional` : kind;
}

/** Where an output is in its review: waiting for the user, handed to an agent, or rejected. */
export type OutputStatus = "pending" | "handed_over" | "rejected";

/** One output a quarantined sub session submitted, kept after the sub session closes. */
export type SubSessionOutput = {
  id: number;
  sessionId: string;
  /** The sub session's name when it submitted the output. */
  name?: string;
  teamId: string;
  /** The agent that created the sub session. */
  ownerSessionId: string;
  /** The agent its owner asked for, which the user hands it to unless they pick another. */
  deliverTo: string;
  fields: OutputFields;
  values: OutputValues;
  /** Pushes and other external writes it made before submitting, as Security recorded them. */
  externalWrites: string[];
  status: OutputStatus;
  /** The agent the user handed it to. */
  handedTo?: string;
  createdAt: string;
  decidedAt?: string;
};

/** The user's decision on a pending output. */
export const decideOutputInputSchema = z.discriminatedUnion("decision", [
  z
    .object({
      outputId: z.number().int().positive(),
      decision: z.literal("hand_over"),
      agentId: z.string().min(1),
    })
    .strict(),
  z.object({ outputId: z.number().int().positive(), decision: z.literal("reject") }).strict(),
]);
export type DecideOutputInput = z.infer<typeof decideOutputInputSchema>;
