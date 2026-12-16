// Federation layer entry point (M2 wires @fedify/fedify actors, WebFinger, NodeInfo, and the 4-stage Inbox pipeline).

const AP_TYPES = ["application/activity+json", "application/ld+json"];

export function acceptsActivityPub(acceptHeader: string | null | undefined): boolean {
  if (!acceptHeader) {
    return false;
  }
  const lower = acceptHeader.toLowerCase();
  return AP_TYPES.some((type) => lower.includes(type));
}
