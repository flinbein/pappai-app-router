// {{data.chat.id}} over an event {name, from, data}. {{data.topicId|0}} gives what to use when the field is missing.
const PLACE = /\{\{\s*((?:data(?:\.[\w$-]+)+)|from|name)\s*(?:\|([^{}]*))?\}\}/g;
const MAX = 256;

/** Whether every {{…}} of a template can be read. */
export const validTemplate = template => typeof template === 'string' && template !== '' && !/\{\{|\}\}/.test(template.replace(PLACE, ''));

/** The text, or null when a field is missing, empty or neither a string nor a number: such an event has no key. */
export function render(template, event) {
  let failed = false;
  const text = template.replace(PLACE, (_, path, fallback) => {
    let value = event;
    for (const part of path.split('.')) value = typeof value === 'object' && value !== null && Object.hasOwn(value, part) ? value[part] : undefined;
    if (value === undefined && fallback !== undefined) return fallback.trim();
    if ((typeof value !== 'string' && !Number.isFinite(value)) || value === '') failed = true;
    return String(value);
  });
  return failed || !text || text.length > MAX ? null : text;
}

/** Whether a template could have made this text. */
export const matchesTemplate = (template, text) => new RegExp(`^${template.split(PLACE).filter((_, i) => i % 3 === 0).map(RegExp.escape).join('[^]+')}$`).test(text);
