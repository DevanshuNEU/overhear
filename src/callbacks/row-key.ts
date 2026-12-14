// The one definition of a call-back row key, `<callId>:<contract>:<findingIndex>`. The store, the routes and the recheck all
// read keys through this file, so a key one of them accepts is a key every one of them accepts. Pure.

/** The contracts that make rows. */
export const ROW_CONTRACTS = ["booked_on_schedule", "promise_backed"] as const;
export type RowContract = (typeof ROW_CONTRACTS)[number];

/** The most digits a finding index may have. A call holds far fewer than 10000 findings per contract. */
export const ROW_INDEX_DIGITS = 4;

const CONTRACT_PART = ROW_CONTRACTS.join("|");
const INDEX_PART = `\\d{1,${ROW_INDEX_DIGITS}}`;

/** A row key whose call id is Retell's charset: groups are call id, contract, index. This is the shape the store files it under. */
export const ROW_KEY = new RegExp(`^([A-Za-z0-9_-]{1,128}):(${CONTRACT_PART}):(${INDEX_PART})$`);
/** A row key of any call id, for a key that is then checked against a known call id: groups are call id, contract, index. */
export const ROW_KEY_ANY_CALL = new RegExp(`^(.+):(${CONTRACT_PART}):(${INDEX_PART})$`);

/** True for a string shaped like a row key. */
export const isRowKeyShape = (key: unknown): key is string => typeof key === "string" && ROW_KEY.test(key);

/** The call id inside a row key, or null when the key is not one. */
export function callIdOfRowKey(key: string): string | null {
  return ROW_KEY.exec(key)?.[1] ?? null;
}
