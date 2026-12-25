/**
 * Normalize incoming config from the content script.
 *
 * Only skills and memories are wired through to the payload mutator after the
 * scope was reduced. Other keys are accepted and ignored for backwards
 * compatibility with stored settings payloads.
 */

export function normalizeConfig(config) {
  const skills = Array.isArray(config.skills)
    ? config.skills
        .map((skill) => ({
          name: String(skill && skill.name ? skill.name : "skill"),
          content: String(skill && skill.content ? skill.content : ""),
        }))
        .filter((skill) => skill.content.trim().length > 0)
    : [];

  const memories = Array.isArray(config.memories)
    ? config.memories
        .map((item) => ({
          key: sanitizeKey(item && item.key),
          value: String(item && item.value ? item.value : ""),
          importance: sanitizeImportance(item && item.importance),
        }))
        .filter((item) => item.key && item.value.trim().length > 0)
    : [];

  return {
    skills,
    memories,
    disableMemory: Boolean(config.disableMemory),
  };
}

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function sanitizeKey(value) {
  const key = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, 64);
  return FORBIDDEN_KEYS.has(key) ? "" : key;
}

export function sanitizeImportance(value) {
  return String(value || "called").toLowerCase() === "always"
    ? "always"
    : "called";
}