// Where this page is shown:
// - "learn": embedded inside learn.liostech.id (shares origin with user accounts,
//   so custom part JS code does not run there, and nothing compiles on a server).
// - "lab": standalone lioslab.dev (its own origin with no user accounts, so
//   custom parts & RPi 3 work, while compiling still runs purely in the browser).
// - unset: local `npm run dev` (also allows local arduino-cli & TCP net bridge).

export const HOST = typeof document !== "undefined" ? document.documentElement.dataset.host ?? "" : "";
export const LEARN = HOST === "learn";
export const LAB = HOST === "lab";
/** Hosted on the public web (no local arduino-cli or local TCP net proxy). */
export const HOSTED = LEARN || LAB;
