import { SUGGESTIONS_DEFAULT_LIMIT, SUGGESTIONS_MAX_LIMIT } from "../domain/suggestions";
import { type ApiHandler, authorized, present, storeCall, userCredential, withParams } from "./context";
import { limitParam, offsetParam } from "./params";

// Mastodon's v1 and v2 SuggestionsController (domain/suggestions.ts).

// Parameters as the directory reads them. An offset past the end answers [], where Mastodon's slice of nil answers 500.
function suggestionsHandler(version: 1 | 2): ApiHandler {
  return withParams(async (c, deps, p) => {
    const input = {
      credential: userCredential(c, deps),
      version,
      offset: offsetParam(p),
      limit: limitParam(p, SUGGESTIONS_DEFAULT_LIMIT, SUGGESTIONS_MAX_LIMIT),
      present: present(c),
    };
    return c.json(authorized(await storeCall(c, deps, (s, b) => s.suggestions(b, input))));
  });
}

export const suggestionsV1 = suggestionsHandler(1);
export const suggestionsV2 = suggestionsHandler(2);

export const dismissSuggestion: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), target: c.req.param("id") ?? "", now: deps.now() };
  return c.json(authorized(await storeCall(c, deps, (s, b) => s.dismissSuggestion(b, input))));
};
