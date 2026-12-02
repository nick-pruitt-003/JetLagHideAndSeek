// Encrypts the virtual deck's card text for the private /deck/ page.
//
//   node scripts/encrypt-deck.mjs
//
// Reads  private/deck-cards.json  (plain text, gitignored)
//        private/deck-key.txt     (gitignored; created on first run)
// Writes src/data/virtual-deck.enc.json (safe to commit)
//
// The key travels only in the link's #fragment, which browsers never send to
// the server. Delete deck-key.txt and re-run to revoke old links.
import { webcrypto } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const path = (p) => new URL(`../${p}`, import.meta.url);
const keyFile = path("private/deck-key.txt");
if (!existsSync(keyFile)) {
    const fresh = webcrypto.getRandomValues(new Uint8Array(16));
    writeFileSync(keyFile, Buffer.from(fresh).toString("base64url"), {
        mode: 0o600,
    });
}
const key = await webcrypto.subtle.importKey(
    "raw",
    Buffer.from(readFileSync(keyFile, "utf8").trim(), "base64url"),
    "AES-GCM",
    false,
    ["encrypt"],
);
const cards = JSON.parse(readFileSync(path("private/deck-cards.json"), "utf8"));
const iv = webcrypto.getRandomValues(new Uint8Array(12));
const data = await webcrypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(JSON.stringify(cards)),
);
writeFileSync(
    path("src/data/virtual-deck.enc.json"),
    JSON.stringify(
        {
            iv: Buffer.from(iv).toString("base64"),
            data: Buffer.from(data).toString("base64"),
        },
        null,
        4,
    ) + "\n",
);
console.log(`Encrypted ${cards.length} card kinds.`);
