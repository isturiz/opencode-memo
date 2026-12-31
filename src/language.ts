/** Instruction for the `language` option: a language name fixes it, and "auto" (default) follows the user. */
export function languageRule(option: unknown) {
  const language = typeof option === "string" ? option.trim() : ""
  const rule =
    !language || language.toLowerCase() === "auto"
      ? "Write memories, with their description, in the language the user writes in"
      : `Write memories, with their description, in ${language}, whatever language the conversation is in`
  return `${rule}; keep quotes and names as they are.`
}
