import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import type { ModelRef } from "./autoreview/config.ts"

/**
 * A model reference as OpenCode takes it. Built rather than decoded: the
 * schema's optional variant goes through a getter run by whichever copy of
 * Effect does the decoding, and with a copy other than the one the schema was
 * built against the variant is dropped without an error. A review would then
 * run on the model's default thinking setting, saying nothing.
 */
export function modelRef(model: ModelRef): Model.Ref {
  return Model.Ref.make({
    providerID: Provider.ID.make(model.providerID),
    id: Model.ID.make(model.id),
    ...(model.variant !== undefined && { variant: Model.VariantID.make(model.variant) }),
  })
}
