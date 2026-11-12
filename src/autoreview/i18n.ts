/**
 * The plugin's own words for the user, in English like the card's `Auto review:`
 * line and the save marker. What the review model writes follows the chat.
 */
export interface Words {
  readonly autoApproved: string
  /** Why the review left the request to the user, when the model gave no reason of its own. */
  readonly noReason: string
  readonly unreadable: string
  readonly keptLooking: (rounds: number) => string
  readonly timeout: (seconds: number) => string
  readonly failed: (error: string) => string
}

export const words: Words = {
  autoApproved: "Auto-approved",
  noReason: "did not clearly allow it, and gave no reason",
  unreadable: "its answer could not be read",
  keptLooking: (rounds) => `still looking at files after ${rounds} rounds`,
  timeout: (seconds) => `no verdict within ${seconds} seconds`,
  failed: (error) => `the call failed (${error})`,
}
