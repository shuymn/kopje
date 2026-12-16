import { chokepoints } from "./chokepoints.js";
import { layering } from "./layering.js";
import { webStrings } from "./web-strings.js";

export default {
  meta: { name: "kopje" },
  rules: {
    chokepoints,
    layering,
    "web-strings": webStrings,
  },
};
