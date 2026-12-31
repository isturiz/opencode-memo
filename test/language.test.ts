import { expect, test } from "bun:test"
import { languageRule } from "../src/language.ts"

test("follows the user's language unless one is fixed", () => {
  for (const option of [undefined, "auto", " Auto ", "", 1]) expect(languageRule(option)).toContain("the user writes in")
  expect(languageRule(" Spanish ")).toContain("in Spanish, whatever language the conversation is in")
})
