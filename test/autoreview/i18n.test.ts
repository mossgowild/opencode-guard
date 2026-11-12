import { describe, expect, test } from "bun:test"
import { words } from "../../src/autoreview/i18n.ts"

describe("the plugin's words", () => {
  test("are English, like the card's review line", () => {
    expect(words.autoApproved).toBe("Auto-approved")
    expect(words.noReason).toBe("did not clearly allow it, and gave no reason")
    expect(words.timeout(60)).toBe("no verdict within 60 seconds")
  })
})
