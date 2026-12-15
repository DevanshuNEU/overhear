// The fixed sentences of "Remove everything Overhear saved on this computer", shared by the route and the page. Pure: the page
// imports it, so it holds no server code.

/** The phrase the request body must carry. The page sends it, so it is not a secret: it only keeps the call from happening by accident. */
export const CONFIRM_PHRASE = "remove everything";

export const LOCAL_DATA_MESSAGE = {
  needsConfirm: 'Send { "confirm": "remove everything" } to remove everything Overhear saved.',
  tooLarge: "That is too long to be a confirmation.",
  unsupported: "Send the confirmation as JSON.",
  failed: "Couldn't remove everything. Some of what Overhear saved may still be on this computer. Try again, or check that the Overhear folder is yours.",
} as const;
