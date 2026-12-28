// What a form offers to choose from, as the trees of openTree: nodes, folders, names of events and methods, fields of data.

export const ICONS = {team: '▣', user: '◉', app: '◆'};

/** The nodes of discover. */
export function nodeTree(nodes) {
  const by = new Map(nodes.map(n => [n.id, {...n}])), roots = [];
  for (const n of by.values()) { const parent = by.get(n.parentId); if (parent) (parent.children ??= []).push(n); else roots.push(n); }
  return roots;
}

/** Names under what they begin with; the group itself stands for the pattern of all of them. features: {name: {description?}} */
export function nameTree(features) {
  const groups = new Map(), roots = [];
  for (const [name, {description}] of Object.entries(features).sort(([a], [b]) => a < b ? -1 : 1)) {
    const dot = name.lastIndexOf('.'), leaf = {id: name, name: name.slice(dot + 1), ...(description ? {note: description} : {})};
    if (dot < 0) { roots.push(leaf); continue; }
    const id = `${name.slice(0, dot)}.*`;
    if (!groups.has(id)) { const group = {id, name: id, children: []}; groups.set(id, group); roots.push(group); }
    groups.get(id).children.push(leaf);
  }
  return roots;
}

const parts = schema => [schema, ...['anyOf', 'oneOf', 'allOf'].flatMap(k => Array.isArray(schema?.[k]) ? schema[k].flatMap(parts) : [])].filter(s => typeof s === 'object' && s !== null);
const propertiesOf = schema => {
  const all = {};
  for (const s of parts(schema)) for (const [name, value] of Object.entries(s.properties ?? {})) all[name] = all[name] ? {anyOf: [all[name], value]} : value;
  return all;
};
const valuesOf = schema => [...new Set(parts(schema).flatMap(s => 'const' in s ? [s.const] : s.enum ?? (s.type === 'boolean' ? [true, false] : [])))];
/** The fields that a schema describes; those with fields of their own only open. */
export function fieldTree(schema, prefix = '', depth = 0) {
  return Object.entries(propertiesOf(schema)).filter(([name]) => !/[.\s]/.test(name)).map(([name, value]) => {
    const id = prefix + name, children = depth < 8 ? fieldTree(value, `${id}.`, depth + 1) : [], values = valuesOf(value), type = parts(value).map(s => s.type).find(Boolean);
    return {id, name, ...(children.length ? {children} : {note: [values.length ? values.join(' | ') : typeof type === 'string' ? type : '', value.description].filter(Boolean).join(' · ')})};
  });
}
/** What a field may be, when the schema lists it; else an empty list. */
export function fieldValues(schema, path) {
  let at = schema;
  for (const name of path.split('.')) { const all = propertiesOf(at); if (!Object.hasOwn(all, name)) return []; at = all[name]; }
  return valuesOf(at);
}

const parentsOf = path => path.split('/').filter(Boolean).slice(0, -1).reduce((all, name) => [...all, `${all.at(-1) === '/' ? '' : all.at(-1)}/${name}`], ['/']);
/** Folders: the way to `value` is open, the rest is read when it is opened. read(path) gives the names of the folders in one. */
export async function folderTree(read, value) {
  const node = (path, name) => ({id: path, name, lazy: true}), load = async n => (await read(n.id)).map(name => node(`${n.id === '/' ? '' : n.id}/${name}`, name)), root = node('/', '/');
  let at = root, last = root;
  for (const path of value?.startsWith('/') ? parentsOf(value) : ['/']) {
    at = path === '/' ? root : at.children?.find(n => n.id === path);
    if (!at) break;
    try { at.children = await load(at); last = at; } catch (e) { if (at === root) throw e; break; }
  }
  // A folder that is not there opens the way to where it would be.
  return {title: 'Choose a folder', roots: [root], load, where: n => n.id, value: last.children.find(n => n.id === value)?.id ?? last.id};
}
