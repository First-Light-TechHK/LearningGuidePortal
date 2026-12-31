export type CoursewareValue = number | string | boolean;
export type CoursewareValues = Record<string, CoursewareValue>;
type CoursewareField = {
  label: string;
  meaning: string;
  type: "number" | "string" | "boolean";
  unit?: string;
  min?: number;
  max?: number;
  integer?: boolean;
  default?: CoursewareValue;
};

export type CoursewareReference = {
  id: string;
  releaseId: string;
  versionId: string;
  coursewareId: string;
  label: string;
  recommend: boolean;
  scope: "lesson" | "course";
  position?: "before" | "after";
  guide: string;
  inputs: CoursewareValues;
  manifest: {
    protocol: 0 | 1;
    entry: string;
    title: string;
    teachingNotes: string;
    inputs: Record<string, CoursewareField>;
    outputs: Record<string, CoursewareField>;
    actions: Record<string, string>;
  };
};

export type CoursewareAction = {
  type: string;
  field?: string;
  before?: CoursewareValue;
  after?: CoursewareValue;
  source: "student" | "courseware";
};

export type CoursewareState = {
  inputs: CoursewareValues;
  outputs: CoursewareValues;
  actions: CoursewareAction[];
};

export type CoursewareCard = {
  instanceId: string;
  reference: CoursewareReference;
  initialInputs: CoursewareValues;
};

export type CoursewareQuestion = {
  referenceId: string;
  instanceId?: string;
  state: CoursewareState;
};

export type CoursewareSuggestion = { instanceId: string; inputs: CoursewareValues };
export type TutorCoursewareEvent = { delta: string } | { courseware: CoursewareCard } | { coursewareSuggestion: CoursewareSuggestion } | { done: true; userCreatedAt?: string };

export function coursewareFilePath(path: string) {
  return path.length <= 220 && path.split("/").every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,90}$/.test(part) && !part.endsWith("."));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateValue(definition: CoursewareField, value: unknown): value is CoursewareValue {
  if (definition.type === "number") {
    return typeof value === "number" && Number.isFinite(value) &&
      (!definition.integer || Number.isInteger(value)) &&
      (definition.min === undefined || value >= definition.min) &&
      (definition.max === undefined || value <= definition.max);
  }
  return definition.type === "boolean" ? typeof value === "boolean" : typeof value === "string" && value.length <= 240;
}

function fieldDefinition(value: unknown): value is CoursewareField {
  if (!isObject(value) || typeof value.label !== "string" || typeof value.meaning !== "string" ||
      (value.type !== "number" && value.type !== "string" && value.type !== "boolean") ||
      (value.unit !== undefined && typeof value.unit !== "string") ||
      (value.integer !== undefined && typeof value.integer !== "boolean")) return false;
  const { min, max } = value;
  if ((min !== undefined && (typeof min !== "number" || !Number.isFinite(min))) ||
      (max !== undefined && (typeof max !== "number" || !Number.isFinite(max))) ||
      (min !== undefined && max !== undefined && min > max)) return false;
  return value.default === undefined || validateValue(value as CoursewareField, value.default);
}

function fieldDefinitions(value: unknown): value is Record<string, CoursewareField> {
  return isObject(value) && Object.values(value).every(fieldDefinition);
}

function textValues(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every(item => typeof item === "string");
}

export function parseCoursewareReference(value: unknown): CoursewareReference | null {
  if (!isObject(value)) return null;
  const { id, releaseId, versionId, coursewareId, label, recommend, scope, position, guide, manifest } = value;
  if (typeof id !== "string" || !id.trim() || typeof releaseId !== "string" || !releaseId.trim() ||
      typeof versionId !== "string" || !versionId.trim() || typeof coursewareId !== "string" || !coursewareId.trim() ||
      typeof label !== "string" || typeof recommend !== "boolean" || (scope !== "lesson" && scope !== "course") ||
      (position !== undefined && position !== "before" && position !== "after") ||
      (guide != null && typeof guide !== "string") || !isObject(manifest)) return null;
  const { protocol, entry, title, teachingNotes, inputs, outputs, actions } = manifest;
  if ((protocol !== 0 && protocol !== 1) || typeof entry !== "string" || !coursewareFilePath(entry) ||
      typeof title !== "string" || typeof teachingNotes !== "string" ||
      !fieldDefinitions(inputs) || !fieldDefinitions(outputs) || !textValues(actions)) return null;
  const overrides = values(inputs, value.inputs);
  if (!overrides) return null;
  return {
    id, releaseId, versionId, coursewareId, label, recommend, scope, ...(position ? { position } : {}), guide: guide ?? "", inputs: overrides,
    manifest: { protocol, entry, title, teachingNotes, inputs, outputs, actions },
  };
}

function values(fields: Record<string, CoursewareField>, value: unknown): CoursewareValues | null {
  if (!isObject(value)) return null;
  const result: CoursewareValues = {};
  for (const [key, current] of Object.entries(value)) {
    if (!Object.hasOwn(fields, key) || !validateValue(fields[key], current)) return null;
    result[key] = current;
  }
  return result;
}

export function coursewareInputs(reference: CoursewareReference, value: unknown) {
  return values(reference.manifest.inputs, value);
}

export function coursewareDefaults(reference: CoursewareReference): CoursewareValues {
  const inputs: CoursewareValues = {};
  for (const [key, definition] of Object.entries(reference.manifest.inputs)) {
    if (definition.default !== undefined) inputs[key] = definition.default;
  }
  return { ...inputs, ...reference.inputs };
}

export function coursewareState(reference: CoursewareReference, value: unknown): CoursewareState | null {
  if (reference.manifest.protocol !== 1 || !isObject(value)) return null;
  const { manifest } = reference;
  const inputs = coursewareInputs(reference, value.inputs);
  const outputs = values(manifest.outputs, value.outputs);
  if (!inputs || !outputs || !Array.isArray(value.actions) || value.actions.length > 5) return null;
  const actions: CoursewareAction[] = [];
  for (const action of value.actions as unknown[]) {
    if (!isObject(action) || typeof action.type !== "string" || !Object.hasOwn(manifest.actions, action.type) ||
        (action.source !== "student" && action.source !== "courseware")) return null;
    if (typeof action.field === "string" && (Object.hasOwn(manifest.inputs, action.field) || Object.hasOwn(manifest.outputs, action.field))) {
      const field = manifest.inputs[action.field] ?? manifest.outputs[action.field];
      if (!validateValue(field, action.before) || !validateValue(field, action.after)) return null;
      actions.push({ type: action.type, field: action.field, before: action.before, after: action.after, source: action.source });
    } else if (action.field === undefined && action.before === undefined && action.after === undefined) {
      actions.push({ type: action.type, source: action.source });
    } else return null;
  }
  return { inputs, outputs, actions };
}
