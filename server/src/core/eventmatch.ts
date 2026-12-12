/**
 * Publishing changes a record, so a webhook listening to "update" that never chose publish or
 * unpublish (every webhook made before they existed) also receives them, with the real event name.
 */
export function wantsEvent(events: string[], event: string) {
  if (events.includes(event)) return true;
  return (event === "publish" || event === "unpublish") && events.includes("update") && !events.includes("publish") && !events.includes("unpublish");
}
