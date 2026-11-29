// @ts-check
/**
 * Recognize the read interface across realms and for structural ReadonlyMap implementations.
 * Ordinary placeholder records may contain arbitrary string keys, including "get" and "has".
 * @param {any} value
 * @returns {value is ReadonlyMap<any, any>}
 */
export function isReadonlyMap(value) {
  return typeof value?.[Symbol.iterator] === "function" && typeof value.get === "function" &&
    typeof value.has === "function" && typeof value.entries === "function";
}
